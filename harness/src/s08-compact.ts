/**
 * s08 · Context Compact —— "上下文总会满，要有办法腾地方"
 *
 * 对应教程：https://learn.shareai.run/zh/s08/
 *
 * 相对 s07 的变化：
 *   - 每次调用模型之前跑一遍压缩器（lib/compact.ts），便宜的先跑，贵的后跑：
 *       L3 大结果落盘 → L1 裁掉中间 → L2 旧结果占位 →（估算 token 仍超过阈值）L4 存档 + 摘要
 *   - API 报“上下文太长”时应急压缩一次再重试
 *   - 新增 compact 工具：模型可以主动要求压缩
 *
 * 阈值可以用环境变量调整（写进 .env 即可），方便观察每一层：
 *   COMPACT_THRESHOLD_TOKENS（默认 100000）  COMPACT_MAX_MESSAGES（默认 50）
 *   COMPACT_KEEP_RECENT_RESULTS（默认 3）     COMPACT_BUDGET_CHARS（默认 200000）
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
import { loadSkillTool, scanSkills, skillCatalog } from "./lib/skills.js";
import { taskTool } from "./lib/subagent.js";
import { initTelemetry } from "./lib/telemetry.js";
import { TodoList, todoTool } from "./lib/todo.js";
import { WORKDIR, buildToolset } from "./lib/tools.js";
import { printTodos, todoPlugin } from "./s05-todo.js";

/** 第一层：技能目录在启动时拼进 system prompt，之后整个会话不变（也有利于 prompt 缓存） */
export function buildSystem(catalog: string) {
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

When the task is done, reply with a short summary and do not call tools.`;
}

async function main() {
  const config = loadConfig();
  const telemetry = initTelemetry({ tags: ["s08"] });
  const client = createClient(config);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const history: Anthropic.MessageParam[] = [];
  const sessionAllow: SessionAllow = new Set();
  const askUser = terminalAsk(rl);
  const todos = new TodoList();

  const skills = scanSkills();
  const SYSTEM = buildSystem(skillCatalog(skills));

  const subTools = buildToolset();
  const subHooks = new HookRegistry().use(auditPlugin()).use(permissionPlugin(askUser, sessionAllow));
  const task = taskTool({ client, model: config.model, maxTokens: config.maxTokens, toolset: subTools, hooks: subHooks });

  const num = (name: string) => (process.env[name] ? Number(process.env[name]) : undefined);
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

  console.log(`s08 compact · ${config.baseURL || "Anthropic 官方"} · model=${config.model}`);
  console.log(`工具：${toolset.defs.map((t) => t.name).join(", ")}`);
  console.log(`技能：${[...skills.keys()].join(", ")}`);
  console.log(
    telemetry.enabled
      ? `\x1b[90mLangfuse 已启用 · session ${telemetry.sessionId}\x1b[0m`
      : "\x1b[90mLangfuse 未启用（运行 npm run setup -- langfuse 配置）\x1b[0m",
  );
  console.log("输入 q 退出");
  while (true) {
    let query: string;
    try {
      query = (await rl.question("\x1b[36ms08 >> \x1b[0m")).trim();
    } catch {
      break;
    }
    if (!query || query === "q" || query === "exit") break;
    const { block } = await hooks.runUserPromptSubmit({ prompt: query });
    if (block) continue;
    history.push({ role: "user", content: query });
    const answer = await telemetry.traceTurn(query, () =>
      runAgentLoop(history, { client, model: config.model, system: SYSTEM, maxTokens: config.maxTokens, toolset, hooks, compactor }),
    );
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
