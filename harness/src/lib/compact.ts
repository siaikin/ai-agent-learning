/**
 * 上下文压缩（s08）："上下文总会满，要有办法腾地方"
 *
 * 每次调用模型之前跑一遍 prepare()，便宜的先跑，贵的后跑：
 *   L3 budget  最后一条 user 消息里的工具结果加起来太大 → 最大的几个写进文件，对话里只留预览和路径   （不调用模型）
 *   L1 snip    消息条数太多 → 保留开头几条和最近的部分，中间裁掉                               （不调用模型）
 *   L2 micro   只保留最近 N 个工具结果的全文，更早的换成一行占位文字                             （不调用模型）
 *   L4 summary 估算 token 仍然超过阈值，或者模型主动调用了 compact 工具 →
 *              先把完整对话存档，再让模型写一份摘要，替换整段历史                                  （调用 1 次模型）
 * 另外：API 报“上下文太长”时，reactive() 做一次应急压缩：摘要 + 最近几条消息。
 *
 * 顺序不能换：budget 必须在 micro 之前，否则大结果还没落盘就被替换成占位文字，内容就真的丢了。
 *
 * 和教程的差异：
 *   - 裁掉中间时不插入一条新的 user 消息（可能造成两条 user 连在一起，部分兼容服务不接受），
 *     而是把说明追加到保留部分最后一条 user 消息里，保证 user / assistant 始终交替
 *   - 切口两边都保证不把 tool_use 和它的 tool_result 拆开：开头部分以 user 结尾，最近部分以 assistant 开头
 *   - 落盘文件放在 <工作目录>/.harness/tool-results/，模型可以直接用 read_file 读回来
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";

import { createMessage } from "./llm.js";
import { WORKDIR, defineTool } from "./tools.js";

type Msg = Anthropic.MessageParam;
type Block = Anthropic.ContentBlockParam;

export interface CompactOptions {
  /** L1：消息超过这么多条才裁剪 */
  maxMessages?: number;
  /** L1：开头至少保留几条 */
  keepHead?: number;
  /** L2：保留最近几个工具结果的全文 */
  keepRecentResults?: number;
  /** L2：短于这个长度的旧结果不替换（替换了也省不了多少） */
  microMinChars?: number;
  /** L3：最后一条 user 消息里工具结果的总字符数上限 */
  budgetChars?: number;
  /** L3：落盘后在对话里保留多少字符的预览 */
  previewChars?: number;
  /** L4：估算 token 超过这个值就做摘要 */
  thresholdTokens?: number;
  /** L4：连续失败几次后停止尝试（熔断） */
  maxFailures?: number;
  /** L4 / 应急：写摘要的函数，通常用 llmSummarizer() */
  summarize: (transcript: string) => Promise<string>;
  /** 存档和落盘的根目录，默认 <工作目录>/.harness */
  dataDir?: string;
}

export interface CompactEvent {
  layer: "L1-snip" | "L2-micro" | "L3-budget" | "L4-summary" | "reactive" | "breaker";
  detail: string;
  charsBefore: number;
  charsAfter: number;
}

const PLACEHOLDER = "[Earlier tool result compacted. Re-run the tool if you need it again.]";

export const sizeOf = (messages: Msg[]) => JSON.stringify(messages).length;
/** 粗略估算：约 4 个字符一个 token（精确计数要调用 count_tokens 接口，教学版不展开） */
export const estimateTokens = (messages: Msg[]) => Math.ceil(sizeOf(messages) / 4);

const blocksOf = (m: Msg): Block[] => (Array.isArray(m.content) ? (m.content as Block[]) : []);
const hasToolUse = (m: Msg | undefined) => !!m && m.role === "assistant" && blocksOf(m).some((b) => b.type === "tool_use");
const isToolResultMsg = (m: Msg | undefined) => !!m && m.role === "user" && blocksOf(m).some((b) => b.type === "tool_result");

/** 在一条 user 消息末尾追加一段文字（字符串内容会先转成文字块）。只用于 user 消息 */
function appendText(m: Msg, text: string): Msg {
  const blocks: Block[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : [...(m.content as Block[])];
  blocks.push({ type: "text", text });
  return { role: "user", content: blocks };
}

/** 把对话序列化成纯文本，交给摘要模型（直接发原始消息会带着没有工具定义的 tool_use 块） */
export function transcriptText(messages: Msg[]): string {
  return messages
    .map((m) => {
      const parts = typeof m.content === "string"
        ? [m.content]
        : (m.content as Block[]).map((b) => {
            if (b.type === "text") return b.text;
            if (b.type === "tool_use") return `[tool_use ${b.name} ${JSON.stringify(b.input)}]`;
            if (b.type === "tool_result") return `[tool_result${b.is_error ? " ERROR" : ""}] ${String(b.content).slice(0, 4000)}`;
            if (b.type === "thinking") return `[thinking] ${b.thinking}`;
            return `[${b.type}]`;
          });
      return `${m.role.toUpperCase()}: ${parts.join("\n")}`;
    })
    .join("\n\n");
}

export class Compactor {
  private o: Required<Omit<CompactOptions, "summarize">> & Pick<CompactOptions, "summarize">;
  private failures = 0;
  private requested = false;

  constructor(opts: CompactOptions) {
    this.o = {
      maxMessages: 50,
      keepHead: 3,
      keepRecentResults: 3,
      microMinChars: 120,
      budgetChars: 200_000,
      previewChars: 2000,
      thresholdTokens: 100_000,
      maxFailures: 3,
      dataDir: path.join(WORKDIR, ".harness"),
      // 只合并有值的选项：没设置的环境变量会以 undefined 传进来，不能覆盖默认值
      ...(Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as CompactOptions),
    };
  }

  /** compact 工具调用它：下一次 prepare() 时无论是否超过阈值都做摘要 */
  request() {
    this.requested = true;
  }

  get breakerOpen() {
    return this.failures >= this.o.maxFailures;
  }

  // ---------- L3：大结果落盘 ----------
  budget(messages: Msg[]): CompactEvent | null {
    const last = messages.at(-1);
    if (!last || !isToolResultMsg(last)) return null;
    const results = blocksOf(last).filter((b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result");
    const len = (b: Anthropic.ToolResultBlockParam) => String(b.content ?? "").length;
    let total = results.reduce((n, b) => n + len(b), 0);
    if (total <= this.o.budgetChars) return null;
    const before = sizeOf(messages);
    const dir = path.join(this.o.dataDir, "tool-results");
    mkdirSync(dir, { recursive: true });
    const persisted: string[] = [];
    for (const block of [...results].sort((a, b) => len(b) - len(a))) {
      if (total <= this.o.budgetChars) break;
      const full = String(block.content);
      const file = path.join(dir, `${block.tool_use_id}.txt`);
      writeFileSync(file, full);
      const rel = path.relative(WORKDIR, file);
      block.content =
        `<persisted-output path="${rel}" chars="${full.length}">\n` +
        `${full.slice(0, this.o.previewChars)}\n` +
        `... (truncated; the full output is saved at ${rel}, read it with read_file if you need more)\n</persisted-output>`;
      total = results.reduce((n, b) => n + len(b), 0);
      persisted.push(`${rel} (${full.length} chars)`);
    }
    return { layer: "L3-budget", detail: `persisted ${persisted.join(", ")}`, charsBefore: before, charsAfter: sizeOf(messages) };
  }

  // ---------- L1：裁掉中间 ----------
  snip(messages: Msg[]): CompactEvent | null {
    if (messages.length <= this.o.maxMessages) return null;
    // 开头部分以 user 结尾：如果停在 assistant（可能带 tool_use），把它的结果也带上
    let headEnd = this.o.keepHead;
    while (headEnd < messages.length && messages[headEnd - 1]!.role !== "user") headEnd++;
    // 最近部分以 assistant 开头：这样它里面的每个 tool_result 都能找到自己的 tool_use
    let tailStart = messages.length - (this.o.maxMessages - headEnd);
    while (tailStart > headEnd && messages[tailStart]!.role !== "assistant") tailStart--;
    if (tailStart <= headEnd) return null;
    const before = sizeOf(messages);
    const dropped = tailStart - headEnd;
    const head = messages.slice(0, headEnd);
    head[head.length - 1] = appendText(head.at(-1)!, `[snipped ${dropped} messages from the middle of the conversation]`);
    messages.splice(0, messages.length, ...head, ...messages.slice(tailStart));
    return { layer: "L1-snip", detail: `dropped ${dropped} messages`, charsBefore: before, charsAfter: sizeOf(messages) };
  }

  // ---------- L2：旧结果占位 ----------
  micro(messages: Msg[]): CompactEvent | null {
    const results = messages.flatMap((m) =>
      m.role === "user" ? blocksOf(m).filter((b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result") : [],
    );
    const old = results.slice(0, Math.max(0, results.length - this.o.keepRecentResults));
    const targets = old.filter((b) => typeof b.content === "string" && b.content !== PLACEHOLDER && b.content.length > this.o.microMinChars);
    if (targets.length === 0) return null;
    const before = sizeOf(messages);
    for (const b of targets) b.content = PLACEHOLDER;
    return { layer: "L2-micro", detail: `${targets.length} old tool results → placeholder`, charsBefore: before, charsAfter: sizeOf(messages) };
  }

  // ---------- L4：存档 + 摘要 ----------
  private saveTranscript(messages: Msg[]): string {
    const dir = path.join(this.o.dataDir, "transcripts");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
    writeFileSync(file, messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    return path.relative(WORKDIR, file);
  }

  async summarizeAll(messages: Msg[], layer: "L4-summary" | "reactive", keepTail = 0): Promise<CompactEvent | null> {
    if (this.breakerOpen) return null;
    const before = sizeOf(messages);
    // 应急压缩保留最近几条：最近部分同样要以 assistant 开头
    let tailStart = keepTail > 0 ? Math.max(1, messages.length - keepTail) : messages.length;
    while (tailStart < messages.length && messages[tailStart]!.role !== "assistant") tailStart++;
    const transcriptPath = this.saveTranscript(messages);
    let summary: string;
    try {
      summary = await this.o.summarize(transcriptText(messages.slice(0, tailStart)));
      this.failures = 0;
    } catch (err) {
      this.failures++;
      return {
        layer: this.breakerOpen ? "breaker" : layer,
        detail: `summary failed (${this.failures}/${this.o.maxFailures}): ${(err as Error).message}`,
        charsBefore: before,
        charsAfter: before,
      };
    }
    const head: Msg = {
      role: "user",
      content:
        `[Conversation compacted. Summary of everything so far:]\n\n${summary}\n\n` +
        `[The full transcript is saved at ${transcriptPath}. Continue the task from where it left off.]`,
    };
    messages.splice(0, messages.length, head, ...messages.slice(tailStart));
    return { layer, detail: `summarized ${tailStart} messages; transcript at ${transcriptPath}`, charsBefore: before, charsAfter: sizeOf(messages) };
  }

  /** 每次调用模型之前调用：按顺序跑完各层，返回实际发生的压缩 */
  async prepare(messages: Msg[]): Promise<CompactEvent[]> {
    const events: CompactEvent[] = [];
    for (const step of [this.budget, this.snip, this.micro]) {
      const e = step.call(this, messages);
      if (e) events.push(e);
    }
    if (this.requested || estimateTokens(messages) > this.o.thresholdTokens) {
      this.requested = false;
      const e = await this.summarizeAll(messages, "L4-summary");
      if (e) events.push(e);
    }
    return events;
  }

  /** API 报“上下文太长”时调用：摘要 + 最近几条消息 */
  reactive(messages: Msg[]) {
    return this.summarizeAll(messages, "reactive", 5);
  }
}

/** 判断一个 API 错误是不是“上下文太长” */
export function isPromptTooLong(err: unknown): boolean {
  const e = err as { status?: number; message?: string };
  return e?.status === 413 || (e?.status === 400 && /prompt is too long|too long|context length|maximum context/i.test(e.message ?? ""));
}

export const SUMMARY_SYSTEM = `You compress a coding agent's conversation so it can continue with a much shorter context.
Respond with TEXT ONLY. Do not call any tools.
Write these sections, keeping every concrete detail needed to continue (file paths, commands, error messages, decisions):
1. Goal: what the user asked for
2. User constraints and preferences
3. Key findings
4. Files created or changed
5. Current state: what was being done at the end
6. Next steps
Reminder: text only, no tool calls.`;

/** 用同一个模型写摘要的 summarize 实现 */
export function llmSummarizer(client: Anthropic, model: string, maxTokens = 4000) {
  return async (transcript: string) => {
    const res = await createMessage(
      client,
      { model, max_tokens: maxTokens, system: SUMMARY_SYSTEM, messages: [{ role: "user", content: `Summarize this conversation:\n\n${transcript}` }] },
      "compact.summary",
    );
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
    if (!text) throw new Error("empty summary");
    return text;
  };
}

/** compact 工具：模型觉得上下文太乱时可以主动要求压缩 */
export function compactTool(compactor: Compactor) {
  return defineTool<Record<string, never>>({
    name: "compact",
    description:
      "Summarize the conversation so far to free up context. Use it when the conversation has become long " +
      "and the earlier details are no longer needed in full. Takes effect before your next step.",
    input_schema: { type: "object", properties: {} },
    handler: () => {
      compactor.request();
      return "Compaction scheduled: the conversation will be summarized before your next step.";
    },
  });
}
