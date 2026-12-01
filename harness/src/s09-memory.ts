/**
 * s09 · Memory —— "压缩会丢细节，要有一层不丢的"
 *
 * 对应教程：https://learn.shareai.run/zh/s09/
 *
 * 相对 s08 的变化（压缩照旧）：
 *   - 记忆存在 <工作目录>/.harness/memory/：每条一个 .md 文件 + MEMORY.md 索引（lib/memory.ts）
 *   - 每个回合开始：重新拼 system prompt（带上最新索引）；side-query 选出相关记忆，全文放进这条 user 消息
 *   - 每个回合结束：从最近几轮对话里提取新记忆写成文件；文件数达到阈值时整理去重
 *
 * 可以用环境变量调整：MEMORY_CONSOLIDATE_THRESHOLD（默认 10）
 * 试试分几轮输入：
 *   I prefer tabs for indentation, not spaces. Remember that.
 *   （退出后重新 npm run s09）Create a Python file called test.py
 *   What did I tell you about my preferences?
 */
import { createInterface } from "node:readline/promises";
import type Anthropic from "@anthropic-ai/sdk";

import { createClient, loadConfig } from "./config.js";
import { runAgentLoop } from "./lib/agent.js";
import { terminalAsk } from "./lib/ask.js";
import { HookRegistry } from "./lib/hooks.js";
import type { SessionAllow } from "./lib/permission.js";
import { auditPlugin, permissionPlugin } from "./lib/plugins.js";
import { Compactor, compactTool, estimateTokens, llmSummarizer } from "./lib/compact.js";
import { DialogueLog, MemoryManager, llmSideQuery } from "./lib/memory.js";
import { loadSkillTool, scanSkills, skillCatalog } from "./lib/skills.js";
import { taskTool } from "./lib/subagent.js";
import { initTelemetry } from "./lib/telemetry.js";
import { TodoList, todoTool } from "./lib/todo.js";
import { WORKDIR, buildToolset } from "./lib/tools.js";
import { printTodos, todoPlugin } from "./s05-todo.js";

/** 技能目录启动时就定了；记忆索引每个回合开始时重新放进来（回合内不变，利于 prompt 缓存） */
export function buildSystem(catalog: string, memorySection: string) {
  return `You are a coding agent running in ${WORKDIR} on ${process.platform}.
For any task with 3 or more steps, first call todo_write with a short plan, then work through it:
keep exactly one item in_progress, and call todo_write again to mark it completed before starting the next.
Use the task tool to delegate a self-contained subtask that needs a lot of reading or exploration.
The subagent starts with no context: put everything it needs into the description.
Prefer the dedicated file tools (read_file, write_file, edit_file, glob) over bash for file operations.
If a tool call is denied, do not retry the same action.

When the conversation gets long and earlier details are no longer needed, you may call compact.

Skills available (call load_skill to get the full instructions before doing a task a skill covers):
${catalog}

${memorySection}

When the task is done, reply with a short summary and do not call tools.`;
}

async function main() {
  const config = loadConfig();
  const telemetry = initTelemetry({ tags: ["s09"] });
  const client = createClient(config);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const history: Anthropic.MessageParam[] = [];
  const sessionAllow: SessionAllow = new Set();
  const askUser = terminalAsk(rl);
  const todos = new TodoList();

  const num = (name: string) => (process.env[name] ? Number(process.env[name]) : undefined);
  const skills = scanSkills();
  const catalog = skillCatalog(skills);
  const memory = new MemoryManager({ ask: llmSideQuery(client, config.model), consolidateThreshold: num("MEMORY_CONSOLIDATE_THRESHOLD") });
  const dialogue = new DialogueLog(3);

  const subTools = buildToolset();
  const subHooks = new HookRegistry().use(auditPlugin()).use(permissionPlugin(askUser, sessionAllow));
  const task = taskTool({ client, model: config.model, maxTokens: config.maxTokens, toolset: subTools, hooks: subHooks });

  const compactor = new Compactor({
    summarize: llmSummarizer(client, config.model),
    thresholdTokens: num("COMPACT_THRESHOLD_TOKENS"),
    maxMessages: num("COMPACT_MAX_MESSAGES"),
    keepRecentResults: num("COMPACT_KEEP_RECENT_RESULTS"),
    budgetChars: num("COMPACT_BUDGET_CHARS"),
  });

  const toolset = buildToolset([todoTool(todos, printTodos), task, loadSkillTool(skills), compactTool(compactor)]);
  const hooks = new HookRegistry()
    .use(auditPlugin())
    .use(permissionPlugin(askUser, sessionAllow))
    .use(todoPlugin(todos));

  console.log(`s09 memory · ${config.baseURL || "Anthropic 官方"} · model=${config.model}`);
  console.log(`工具：${toolset.defs.map((t) => t.name).join(", ")}`);
  console.log(`技能：${[...skills.keys()].join(", ")}`);
  const saved = memory.store.list();
  console.log(`记忆：${saved.length ? saved.map((m) => m.name).join(", ") : "（还没有）"} \x1b[90m${memory.store.dir}\x1b[0m`);
  console.log(
    telemetry.enabled
      ? `\x1b[90mLangfuse 已启用 · session ${telemetry.sessionId}\x1b[0m`
      : "\x1b[90mLangfuse 未启用（运行 npm run setup -- langfuse 配置）\x1b[0m",
  );
  console.log("输入 q 退出");
  while (true) {
    let query: string;
    try {
      query = (await rl.question("\x1b[36ms09 >> \x1b[0m")).trim();
    } catch {
      break;
    }
    if (!query || query === "q" || query === "exit") break;
    const { block } = await hooks.runUserPromptSubmit({ prompt: query });
    if (block) continue;
    const answer = await telemetry.traceTurn(query, async () => {
      // 回合开始：召回相关记忆，全文放在用户这句话前面（同一条 user 消息里的两个 text 块）
      const recalled = await memory.recall(query, history);
      if (recalled.files.length) console.log(`\x1b[35m[memory recall · ${recalled.via}]\x1b[0m ${recalled.files.join(", ")}`);
      else if (recalled.error) console.log(`\x1b[90m[memory recall] side-query 失败（${recalled.error}），关键词也没匹配到\x1b[0m`);
      history.push({ role: "user", content: recalled.text ? [{ type: "text", text: recalled.text }, { type: "text", text: query }] : query });

      const system = buildSystem(catalog, memory.systemSection());
      const reply = await runAgentLoop(history, { client, model: config.model, system, maxTokens: config.maxTokens, toolset, hooks, compactor });

      // 回合结束：提取新记忆，必要时整理
      dialogue.add(query, reply);
      try {
        const r = await memory.extract(dialogue.text());
        for (const m of r.saved) console.log(`\x1b[35m[memory saved]\x1b[0m ${m.name} \x1b[90m(${m.type}) ${m.description}\x1b[0m`);
        for (const n of r.forgotten) console.log(`\x1b[35m[memory forgot]\x1b[0m ${n}`);
        const c = await memory.consolidate();
        if (c) console.log(`\x1b[35m[memory consolidated]\x1b[0m ${c.before} → ${c.after} files \x1b[90m(backup: ${c.backup})\x1b[0m`);
      } catch (err) {
        console.log(`\x1b[33m⚠ 记忆提取失败：${(err as Error).message}\x1b[0m`);
      }
      return reply;
    });
    console.log(`\n${answer}\n`);
    console.log(`\x1b[90m（对话历史：${history.length} 条消息，约 ${estimateTokens(history)} token）\x1b[0m`);
  }
  rl.close();
  if (telemetry.enabled) console.log("\x1b[90m正在把剩余数据发送到 Langfuse…\x1b[0m");
  await telemetry.shutdown();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
