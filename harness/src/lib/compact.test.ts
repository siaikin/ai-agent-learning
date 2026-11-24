import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";

import { Compactor, compactTool, estimateTokens, isPromptTooLong } from "./compact.js";

type Msg = Anthropic.MessageParam;
const tmp = () => mkdtempSync(path.join(tmpdir(), "compact-"));
const okSummary = async () => "SUMMARY";

/** 造一段合法的对话：user 提问，之后 n 轮「assistant 调工具 → user 返回结果」 */
function conversation(rounds: number, resultSize = 10): Msg[] {
  const msgs: Msg[] = [{ role: "user", content: "start the task" }];
  for (let i = 0; i < rounds; i++) {
    msgs.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "read_file", input: { path: `f${i}` } }] });
    msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: `r${i}:` + "x".repeat(resultSize) }] });
  }
  return msgs;
}

/** 检查对话结构合法：第一条是 user、角色交替、每个 tool_use 下一条都有对应的 tool_result、没有孤立的 tool_result */
function assertValid(msgs: Msg[]) {
  assert.equal(msgs[0]!.role, "user", "first message must be user");
  for (let i = 1; i < msgs.length; i++) assert.notEqual(msgs[i]!.role, msgs[i - 1]!.role, `roles alternate at ${i}`);
  for (let i = 0; i < msgs.length; i++) {
    const blocks = Array.isArray(msgs[i]!.content) ? (msgs[i]!.content as Anthropic.ContentBlockParam[]) : [];
    const uses = blocks.filter((b) => b.type === "tool_use").map((b) => (b as Anthropic.ToolUseBlockParam).id);
    const next = msgs[i + 1];
    const nextResults = next && Array.isArray(next.content)
      ? (next.content as Anthropic.ContentBlockParam[]).filter((b) => b.type === "tool_result").map((b) => (b as Anthropic.ToolResultBlockParam).tool_use_id)
      : [];
    for (const id of uses) assert.ok(nextResults.includes(id), `tool_use ${id} answered`);
    const results = blocks.filter((b) => b.type === "tool_result").map((b) => (b as Anthropic.ToolResultBlockParam).tool_use_id);
    const prev = msgs[i - 1];
    const prevUses = prev && Array.isArray(prev.content)
      ? (prev.content as Anthropic.ContentBlockParam[]).filter((b) => b.type === "tool_use").map((b) => (b as Anthropic.ToolUseBlockParam).id)
      : [];
    for (const id of results) assert.ok(prevUses.includes(id), `tool_result ${id} has its tool_use`);
  }
}

test("L1 snip：超过上限时保留开头和最近部分，结构仍然合法，并留下说明", () => {
  const c = new Compactor({ summarize: okSummary, maxMessages: 20, keepHead: 3, dataDir: tmp() });
  const msgs = conversation(30); // 61 条
  const e = c.snip(msgs)!;
  assert.ok(e && msgs.length <= 21, `length ${msgs.length}`);
  assertValid(msgs);
  assert.match(JSON.stringify(msgs), /snipped \d+ messages/);
  assert.match(JSON.stringify(msgs.at(-1)), /r29:/, "最新的结果保留");
  assert.equal(c.snip(conversation(5)), null, "没超过上限不处理");
});

test("L1 snip：不同的 keepHead / maxMessages 组合下都保持合法", () => {
  for (const keepHead of [1, 2, 3, 4, 5]) {
    for (const max of [6, 7, 10, 15]) {
      const c = new Compactor({ summarize: okSummary, maxMessages: max, keepHead, dataDir: tmp() });
      const msgs = conversation(12);
      c.snip(msgs);
      assertValid(msgs);
    }
  }
});

test("L2 micro：只保留最近 3 个结果的全文，更早的长结果换成占位，短结果不动", () => {
  const c = new Compactor({ summarize: okSummary, keepRecentResults: 3, microMinChars: 50, dataDir: tmp() });
  const msgs = conversation(6, 200);
  (msgs[2]!.content as Anthropic.ToolResultBlockParam[])[0]!.content = "short";
  const e = c.micro(msgs)!;
  assert.equal(e.detail, "2 old tool results → placeholder");
  const contents = msgs.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").map((b) => String((b as Anthropic.ToolResultBlockParam).content));
  assert.equal(contents[0], "short");
  assert.match(contents[1]!, /Earlier tool result compacted/);
  assert.match(contents[3]!, /^r3:/);
  assert.match(contents[5]!, /^r5:/);
  assert.equal(c.micro(msgs), null, "已经占位的不再重复处理");
});

test("L3 budget：最后一条消息的结果超过预算时，最大的先落盘，对话里只留预览和路径", () => {
  const dir = tmp();
  const c = new Compactor({ summarize: okSummary, budgetChars: 1000, previewChars: 20, dataDir: dir });
  const msgs: Msg[] = [
    { role: "user", content: "go" },
    { role: "assistant", content: [
      { type: "tool_use", id: "big", name: "bash", input: {} },
      { type: "tool_use", id: "small", name: "bash", input: {} },
    ] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "big", content: "B".repeat(5000) },
      { type: "tool_result", tool_use_id: "small", content: "S".repeat(300) },
    ] },
  ];
  const e = c.budget(msgs)!;
  assert.match(e.detail, /big\.txt \(5000 chars\)/);
  const [big, small] = msgs[2]!.content as Anthropic.ToolResultBlockParam[];
  assert.match(String(big!.content), /^<persisted-output path=".*big\.txt" chars="5000">\nBBBBBBBBBBBBBBBBBBBB\n/);
  assert.equal(String(small!.content), "S".repeat(300), "降到预算以内后不再处理更小的");
  assert.equal(readFileSync(path.join(dir, "tool-results", "big.txt"), "utf8"), "B".repeat(5000), "完整内容在磁盘上");
});

test("prepare：budget 在 micro 之前跑，大结果先落盘再被占位，内容不会丢", async () => {
  const dir = tmp();
  const c = new Compactor({ summarize: okSummary, budgetChars: 1000, keepRecentResults: 0, dataDir: dir });
  const msgs = conversation(1, 5000);
  const events = await c.prepare(msgs);
  assert.deepEqual(events.map((e) => e.layer), ["L3-budget", "L2-micro"]);
  assert.ok(existsSync(path.join(dir, "tool-results", "t0.txt")));
});

test("L4：超过阈值时存档并用摘要替换整段历史", async () => {
  const dir = tmp();
  let seen = "";
  const c = new Compactor({ summarize: async (t) => ((seen = t), "GOAL: test"), thresholdTokens: 100, dataDir: dir });
  const msgs = conversation(10, 100);
  const events = await c.prepare(msgs);
  assert.ok(events.some((e) => e.layer === "L4-summary"));
  assert.equal(msgs.length, 1);
  assert.match(String(msgs[0]!.content), /Summary of everything so far:\]\n\nGOAL: test/);
  assert.match(seen, /ASSISTANT: \[tool_use read_file/);
  const transcript = String(msgs[0]!.content).match(/saved at (\S+)\./)![1]!;
  assert.ok(transcript.includes("transcripts"));
});

test("compact 工具：模型主动要求时，下一次 prepare 无视阈值做摘要", async () => {
  const c = new Compactor({ summarize: okSummary, thresholdTokens: 10_000_000, dataDir: tmp() });
  const tool = compactTool(c);
  const msgs = conversation(2);
  assert.deepEqual(await c.prepare(msgs), []);
  assert.match(await tool.handler({}), /scheduled/);
  const events = await c.prepare(msgs);
  assert.equal(events[0]!.layer, "L4-summary");
  assert.equal(msgs.length, 1);
});

test("熔断：摘要连续失败 3 次后不再尝试", async () => {
  let calls = 0;
  const c = new Compactor({ summarize: async () => { calls++; throw new Error("boom"); }, thresholdTokens: 1, maxFailures: 3, dataDir: tmp() });
  const msgs = conversation(3);
  const layers: string[] = [];
  for (let i = 0; i < 5; i++) layers.push(...(await c.prepare(msgs)).map((e) => e.layer));
  assert.equal(calls, 3);
  assert.deepEqual(layers.filter((l) => l !== "L2-micro"), ["L4-summary", "L4-summary", "breaker"]);
  assert.ok(c.breakerOpen);
  assert.equal(msgs.length, 7, "失败时不修改对话");
});

test("reactive：摘要 + 保留最近几条，最近部分以 assistant 开头，结构合法", async () => {
  const c = new Compactor({ summarize: okSummary, dataDir: tmp() });
  const msgs = conversation(10);
  const e = (await c.reactive(msgs))!;
  assert.equal(e.layer, "reactive");
  assertValid(msgs);
  assert.ok(msgs.length <= 6 && msgs.length >= 3, `length ${msgs.length}`);
  assert.match(String(msgs[0]!.content), /SUMMARY/);
  assert.match(JSON.stringify(msgs.at(-1)), /r9:/);
});

test("传入 undefined 的选项不会覆盖默认值", () => {
  const c = new Compactor({ summarize: okSummary, maxMessages: undefined, dataDir: tmp() });
  assert.equal(c.snip(conversation(20)), null, "默认上限 50 条，41 条不裁剪");
  assert.ok(c.snip(conversation(30)), "61 条超过默认上限");
});

test("isPromptTooLong 和 estimateTokens", () => {
  assert.ok(isPromptTooLong({ status: 400, message: "prompt is too long: 250000 tokens > 200000 maximum" }));
  assert.ok(isPromptTooLong({ status: 413, message: "Request too large" }));
  assert.ok(!isPromptTooLong({ status: 400, message: "invalid tool schema" }));
  assert.ok(!isPromptTooLong(new Error("network")));
  assert.equal(estimateTokens([{ role: "user", content: "x".repeat(396) }]), Math.ceil(JSON.stringify([{ role: "user", content: "x".repeat(396) }]).length / 4));
});
