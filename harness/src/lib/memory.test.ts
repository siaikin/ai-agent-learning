import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";

import { DialogueLog, MemoryManager, MemoryStore, keywordSelect, parseJsonArray, slugify, validateDraft, type SideQuery } from "./memory.js";

const tmp = () => mkdtempSync(path.join(tmpdir(), "memory-"));
const tabs = { name: "user-preference-tabs", type: "user" as const, description: "User prefers tabs for indentation", body: "Use tabs, not spaces.\nWhy: matches the codebase.\nHow to apply: always indent with tabs." };
const quotes = { name: "single-quotes", type: "user" as const, description: "User prefers single quotes in JS/TS strings", body: "Use single quotes." };
const linear = { name: "pipeline-bugs-linear", type: "reference" as const, description: "Pipeline bugs are tracked in Linear project INGEST", body: "See Linear INGEST." };

/** 记录每次 side-query 的假模型：按 name 返回预设回复 */
function fakeAsk(replies: Record<string, string | (() => string)>) {
  const calls: { system: string; user: string; name: string }[] = [];
  const ask: SideQuery = async (system, user, name) => {
    calls.push({ system, user, name });
    const r = replies[name];
    if (r === undefined) throw new Error(`no reply for ${name}`);
    return typeof r === "function" ? r() : r;
  };
  return { ask, calls };
}

test("slugify / validateDraft：文件名只留安全字符，类型必须是四类之一", () => {
  assert.equal(slugify("User Preference: Tabs!"), "user-preference-tabs");
  assert.equal(slugify("../../etc/passwd"), "etc-passwd");
  assert.throws(() => slugify("用户偏好"), /no usable characters/);
  assert.equal(validateDraft({ ...tabs, type: "secret" }), "bad type secret");
  assert.equal(validateDraft({ ...tabs, body: "" }), "missing body");
  assert.deepEqual(validateDraft({ ...tabs, description: "  a\n b " }), { ...tabs, description: "a b" });
});

test("MemoryStore：写文件带 frontmatter，自动重建索引，同名覆盖，forget 删除", () => {
  const dir = tmp();
  const s = new MemoryStore(dir);
  s.write(tabs);
  s.write(linear);
  assert.match(readFileSync(path.join(dir, "user-preference-tabs.md"), "utf8"), /^---\nname: user-preference-tabs\ndescription: User prefers tabs for indentation\ntype: user\n---\n\nUse tabs/);
  assert.match(s.index(), /- \[user-preference-tabs\]\(user-preference-tabs\.md\) — User prefers tabs for indentation/);
  assert.equal(s.list().length, 2);
  s.write({ ...tabs, description: "User prefers tabs (width 4)" });
  assert.equal(s.list().length, 2, "同名覆盖，不新增");
  assert.match(s.index(), /width 4/);
  assert.ok(s.remove("user-preference-tabs"));
  assert.ok(!s.remove("user-preference-tabs"));
  assert.doesNotMatch(s.index(), /tabs/);
});

test("MemoryStore：格式不对的文件、MEMORY.md 本身都不算记忆；读取超过 4KB 截断", () => {
  const dir = tmp();
  const s = new MemoryStore(dir);
  s.write(tabs);
  writeFileSync(path.join(dir, "broken.md"), "no frontmatter here");
  writeFileSync(path.join(dir, "big.md"), `---\nname: big\ndescription: big one\ntype: project\n---\n${"x".repeat(6000)}`);
  assert.deepEqual(s.list().map((m) => m.file).sort(), ["big.md", "user-preference-tabs.md"]);
  assert.match(s.read("big.md"), /\[truncated: memory file is longer than 4096 bytes\]$/);
  assert.ok(Buffer.byteLength(s.read("big.md")) < 4200);
});

test("召回：side-query 选出的记忆全文放进 user 消息，索引在 system 里", async () => {
  const s = new MemoryStore(tmp());
  s.write(tabs); s.write(quotes); s.write(linear);
  const { ask, calls } = fakeAsk({ "memory.select": "Sure: [1, 1, 99, 0]" });
  const mm = new MemoryManager({ store: s, ask });
  assert.match(mm.systemSection(), /Index of saved memories:\n- \[/);
  const cat = s.list();
  const r = await mm.recall("write a python file", []);
  assert.equal(r.via, "llm");
  assert.deepEqual(r.files, [cat[1]!.file, cat[0]!.file], "去重、丢掉越界编号、保持顺序");
  assert.match(r.text!, /<memory file="[a-z-]+\.md" type="(user|reference)">\n/);
  assert.doesNotMatch(r.text!, /^---/m, "注入正文，不带 frontmatter");
  assert.match(calls[0]!.user, /User's current message:\nwrite a python file\n\nMemory catalog:\n0: /);
});

test("召回：已经在上下文里的记忆不重复注入", async () => {
  const s = new MemoryStore(tmp());
  s.write(tabs); s.write(quotes);
  const { ask, calls } = fakeAsk({ "memory.select": "[0]" });
  const mm = new MemoryManager({ store: s, ask });
  const history: Anthropic.MessageParam[] = [];
  const first = await mm.recall("indent this file", history);
  history.push({ role: "user", content: [{ type: "text", text: first.text! }, { type: "text", text: "indent this file" }] });
  await mm.recall("and again", history);
  assert.equal(calls[1]!.user.match(/^\d+: /gm)!.length, 1, "第二次目录里只剩没注入过的那条");
});

test("召回：side-query 失败时退回关键词匹配；没有记忆时不调用模型", async () => {
  const s = new MemoryStore(tmp());
  const { ask, calls } = fakeAsk({ "memory.select": "I think none?" });
  const mm = new MemoryManager({ store: s, ask });
  assert.deepEqual(await mm.recall("hello", []), { text: null, files: [], via: "none" });
  assert.equal(calls.length, 0);
  s.write(tabs); s.write(linear);
  const r = await mm.recall("where are pipeline bugs tracked?", []);
  assert.equal(r.via, "keyword");
  assert.deepEqual(r.files, ["pipeline-bugs-linear.md"]);
  assert.match(r.error!, /could not parse/);
});

test("召回：会话注入预算用完后不再注入", async () => {
  const s = new MemoryStore(tmp());
  s.write(tabs); s.write(quotes);
  const mm = new MemoryManager({ store: s, ask: fakeAsk({ "memory.select": "[0, 1]" }).ask, sessionBudget: 250 });
  const r = await mm.recall("x", []);
  assert.equal(r.files.length, 1);
});

test("提取：写入新记忆、更新同名、forget 删除，不合法的跳过", async () => {
  const s = new MemoryStore(tmp());
  s.write(tabs);
  const reply = JSON.stringify([
    quotes,
    { ...tabs, description: "User prefers tabs, width 4" },
    { forget: "pipeline-bugs-linear" },
    { name: "x", type: "secret", description: "d", body: "b" },
  ]);
  const { ask, calls } = fakeAsk({ "memory.extract": "```json\n" + reply + "\n```" });
  const mm = new MemoryManager({ store: s, ask });
  const r = await mm.extract("USER: I prefer single quotes.\nASSISTANT: ok");
  assert.deepEqual(r.saved.map((m) => m.name), ["single-quotes", "user-preference-tabs"]);
  assert.deepEqual(r.skipped, ["forget pipeline-bugs-linear: not found", "bad type secret"]);
  assert.match(calls[0]!.user, /Existing memories:\n- user-preference-tabs \(user\): User prefers tabs for indentation/);
  assert.equal(s.list().length, 2);
  assert.match(s.index(), /width 4/);
});

test("提取：模型回复解析不了时什么都不写", async () => {
  const s = new MemoryStore(tmp());
  const mm = new MemoryManager({ store: s, ask: fakeAsk({ "memory.extract": "nothing to save" }).ask });
  const r = await mm.extract("USER: hi");
  assert.equal(r.saved.length, 0);
  assert.equal(s.list().length, 0);
});

test("整理：未到阈值不动；到阈值后备份旧文件并替换；结果不合法或变多时不动", async () => {
  const dir = tmp();
  const s = new MemoryStore(dir);
  for (let i = 0; i < 3; i++) s.write({ ...tabs, name: `tabs-${i}` });
  s.write(quotes);
  const merged = JSON.stringify([tabs, quotes]);
  let reply = merged;
  const mm = new MemoryManager({ store: s, ask: fakeAsk({ "memory.consolidate": () => reply }).ask, consolidateThreshold: 4 });
  reply = JSON.stringify([{ ...tabs, type: "bad" }]);
  assert.equal(await mm.consolidate(), null, "不合法");
  reply = JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ ...tabs, name: `n${i}` })));
  assert.equal(await mm.consolidate(), null, "变多");
  assert.equal(s.list().length, 4);
  reply = merged;
  const r = (await mm.consolidate())!;
  assert.deepEqual([r.before, r.after], [4, 2]);
  assert.deepEqual(s.list().map((m) => m.name).sort(), ["single-quotes", "user-preference-tabs"]);
  assert.equal(readdirSync(r.backup).length, 4, "旧文件都在备份里");
  assert.ok(existsSync(path.join(dir, "MEMORY.md")));
  const small = new MemoryManager({ store: new MemoryStore(tmp()), ask: fakeAsk({}).ask });
  assert.equal(await small.consolidate(), null);
});

test("keywordSelect / parseJsonArray / DialogueLog", () => {
  const s = new MemoryStore(tmp());
  s.write(tabs); s.write(linear);
  assert.deepEqual(keywordSelect(s.list(), "use tabs please").map((m) => m.name), ["user-preference-tabs"]);
  assert.deepEqual(keywordSelect(s.list(), "the and for"), []);
  assert.deepEqual(parseJsonArray("x [1, 2] y"), [1, 2]);
  assert.equal(parseJsonArray("[oops"), null);
  const d = new DialogueLog(2);
  d.add("a", "1"); d.add("b", "2"); d.add("c", "3");
  assert.equal(d.text(), "USER: b\nASSISTANT: 2\n\nUSER: c\nASSISTANT: 3");
});
