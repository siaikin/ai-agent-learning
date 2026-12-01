/**
 * 记忆（s09）："压缩会丢细节，要有一层不丢的"
 *
 * 存储：<工作目录>/.harness/memory/ 下每条记忆一个 .md 文件（YAML frontmatter：name / description / type），
 *       MEMORY.md 是索引，一行一条：- [name](file.md) — description
 *
 * 四条路径：
 *   1. 索引常驻 system prompt：每个用户回合开始时重新拼一次（记忆只在回合结束时变，回合内 system 不变，利于 prompt 缓存）
 *   2. 按需召回：回合开始时把用户这句话 + 记忆目录发给模型做一次 side-query，选出最多 5 条，
 *      全文放进这条 user 消息（不改 system）。side-query 失败就退回关键词匹配
 *   3. 提取：回合结束后，把最近几轮对话 + 已有记忆发给模型，让它找出值得长期保存的新信息，写成文件
 *   4. 整理：文件数达到阈值（默认 10）时，让模型合并重复、解决矛盾、删掉过时的；旧文件先备份
 *
 * 四类记忆：user（你是谁/偏好）、feedback（怎么做事）、project（正在发生什么）、reference（东西在哪）
 *
 * 和教程的差异：
 *   - 存在 .harness/memory/（和审计日志、压缩存档放一起），而不是 .memory/
 *   - 文件名由 name 转成 [a-z0-9-] 的 slug，模型给的名字不能带路径跳出目录
 *   - 召回时跳过“还在上下文里”的记忆，避免同一条反复注入；被压缩掉之后才会再次召回
 *   - 提取看的是另外记下的最近几轮“用户原话 + 最终回答”，不受回合内压缩影响
 *   - 提取支持 forget：用户说“忘掉某条”时删除对应文件
 *   - 整理前把旧文件备份到 .harness/memory/.backup/<时间>/，模型返回的结果校验不过就不动
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";

import { parseFrontmatter } from "./skills.js";
import { createMessage, textOf } from "./llm.js";
import { WORKDIR } from "./tools.js";

export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface MemoryDraft {
  name: string;
  type: MemoryType;
  description: string;
  body: string;
}
export interface Memory extends MemoryDraft {
  file: string;
  mtimeMs: number;
}

const INDEX = "MEMORY.md";
const MAX_FILES = 200; // 和 Claude Code 一样最多扫描 200 个
const MAX_FILE_BYTES = 4096; // 召回时每个文件最多注入 4KB
const MAX_INDEX_LINES = 200; // 索引最多 200 行 / 25KB
const MAX_INDEX_BYTES = 25_000;

/** 名字转文件名：只留小写字母、数字和连字符，最长 60 */
export function slugify(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  if (!slug) throw new Error(`memory name "${name}" has no usable characters (use English letters or digits)`);
  return slug;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** 校验模型给出的一条记忆，返回规范化后的草稿或错误说明 */
export function validateDraft(x: unknown): MemoryDraft | string {
  if (!x || typeof x !== "object") return "not an object";
  const o = x as Record<string, unknown>;
  for (const k of ["name", "type", "description", "body"]) if (typeof o[k] !== "string" || !(o[k] as string).trim()) return `missing ${k}`;
  if (!MEMORY_TYPES.includes(o.type as MemoryType)) return `bad type ${String(o.type)}`;
  try {
    slugify(o.name as string);
  } catch (e) {
    return (e as Error).message;
  }
  return { name: oneLine(o.name as string), type: o.type as MemoryType, description: oneLine(o.description as string).slice(0, 200), body: (o.body as string).trim() };
}

/** 从模型回复里取出 JSON 数组（允许前后有说明文字或 ``` 代码块） */
export function parseJsonArray(text: string): unknown[] | null {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < start) return null;
  try {
    const v = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export class MemoryStore {
  constructor(readonly dir = path.join(WORKDIR, ".harness", "memory")) {}

  /** 所有记忆，按修改时间从新到旧，最多 200 个；格式不对的文件跳过 */
  list(): Memory[] {
    if (!existsSync(this.dir)) return [];
    const out: Memory[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".md") || f === INDEX) continue;
      const full = path.join(this.dir, f);
      if (!statSync(full).isFile()) continue;
      const { meta, body } = parseFrontmatter(readFileSync(full, "utf8"));
      const d = validateDraft({ ...meta, body });
      if (typeof d === "string") continue;
      out.push({ ...d, file: f, mtimeMs: statSync(full).mtimeMs });
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file)).slice(0, MAX_FILES);
  }

  /** 写一条记忆（同名覆盖），然后重建索引 */
  write(d: MemoryDraft): Memory {
    mkdirSync(this.dir, { recursive: true });
    const file = `${slugify(d.name)}.md`;
    const desc = oneLine(d.description);
    writeFileSync(path.join(this.dir, file), `---\nname: ${oneLine(d.name)}\ndescription: ${desc}\ntype: ${d.type}\n---\n\n${d.body.trim()}\n`);
    this.rebuildIndex();
    return { ...d, file, mtimeMs: Date.now() };
  }

  /** 按名字删除（forget），返回是否删到了 */
  remove(name: string): boolean {
    let file: string;
    try {
      file = path.join(this.dir, `${slugify(name)}.md`);
    } catch {
      return false;
    }
    if (!existsSync(file)) return false;
    rmSync(file);
    this.rebuildIndex();
    return true;
  }

  /** 读一条记忆的全文（召回用），超过 4KB 截断 */
  read(file: string): string {
    const raw = readFileSync(path.join(this.dir, path.basename(file)), "utf8");
    const buf = Buffer.from(raw);
    return buf.length <= MAX_FILE_BYTES ? raw : `${buf.subarray(0, MAX_FILE_BYTES).toString("utf8")}\n[truncated: memory file is longer than ${MAX_FILE_BYTES} bytes]`;
  }

  rebuildIndex() {
    mkdirSync(this.dir, { recursive: true });
    const lines = this.list().map((m) => `- [${m.name}](${m.file}) — ${m.description}`);
    writeFileSync(path.join(this.dir, INDEX), lines.length ? `${lines.join("\n")}\n` : "");
  }

  /** 给 system prompt 用的索引内容（最多 200 行 / 25KB） */
  index(): string {
    const p = path.join(this.dir, INDEX);
    if (!existsSync(p)) return "";
    let lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    const dropped = Math.max(0, lines.length - MAX_INDEX_LINES);
    lines = lines.slice(0, MAX_INDEX_LINES);
    while (lines.length && Buffer.byteLength(lines.join("\n")) > MAX_INDEX_BYTES) lines.pop();
    return lines.join("\n") + (dropped ? `\n(${dropped} more not shown)` : "");
  }

  /** 整理用：先把现有文件备份，再整体替换成新的一组 */
  replaceAll(drafts: MemoryDraft[]): string {
    const backup = path.join(this.dir, ".backup", new Date().toISOString().replace(/[:.]/g, "-"));
    mkdirSync(backup, { recursive: true });
    for (const m of this.list()) {
      cpSync(path.join(this.dir, m.file), path.join(backup, m.file));
      rmSync(path.join(this.dir, m.file));
    }
    for (const d of drafts) this.write(d);
    this.rebuildIndex();
    return backup;
  }
}

/** 一次不带工具的 side-query：给 system 和一段 user 文本，返回模型的文字回复。测试时可以换成假的 */
export type SideQuery = (system: string, user: string, name: string) => Promise<string>;

export function llmSideQuery(client: Anthropic, model: string, maxTokens = 2000): SideQuery {
  return async (system, user, name) => {
    const res = await createMessage(client, { model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }, name);
    return textOf(res.content).trim();
  };
}

export const SELECT_SYSTEM = `You select memories that will clearly help with the user's current request.
You get the recent conversation and a numbered catalog of memories (name — description).
Return ONLY a JSON array of catalog numbers, at most 5, most useful first, for example [2, 0].
Only pick a memory if its name and description show it is relevant. If unsure, leave it out. Return [] if none apply.`;

export const EXTRACT_SYSTEM = `You maintain long-term memory for a coding agent. Read the recent dialogue and decide what is worth remembering in future sessions.
Save only stable, reusable information:
- user: who the user is, their preferences (e.g. "uses tabs, not spaces")
- feedback: how the user wants work done, corrections they gave (e.g. "do not mock the database in tests")
- project: ongoing facts about the project that are not obvious from the code (e.g. "auth rewrite is driven by compliance")
- reference: where to find things (e.g. "pipeline bugs are tracked in Linear project INGEST")
Do NOT save: one-off task details, things already in the code or git history, secrets or credentials, guesses.
If the user explicitly asks to remember something, save it. If the user asks to forget something, return {"forget": "<existing memory name>"}.
To update an existing memory, reuse its exact name.
Return ONLY a JSON array. Each item is {"name","type","description","body"} or {"forget"}.
name: short English kebab-case id. description: one line. body: the fact, then "Why:" and "How to apply:" lines.
Return [] if there is nothing new.`;

export const CONSOLIDATE_SYSTEM = `You tidy up a coding agent's long-term memory files.
Merge duplicates, resolve contradictions (keep the newest; the list is newest first), and drop memories that are obsolete.
Keep every distinct, still-valid fact. Do not invent anything new.
Return ONLY a JSON array of {"name","type","description","body"}; type is one of user, feedback, project, reference.`;

/** side-query 失败时的退路：用户这句话里的词出现在 name / description 里就算相关 */
export function keywordSelect(memories: Memory[], text: string, max = 5): Memory[] {
  const words = new Set((text.toLowerCase().match(/[a-z0-9]{3,}|[一-鿿]{2,}/g) ?? []).filter((w) => !STOP.has(w)));
  const scored = memories
    .map((m) => {
      const hay = `${m.name} ${m.description}`.toLowerCase().replace(/-/g, " ");
      let score = 0;
      for (const w of words) if (hay.includes(w)) score++;
      return { m, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, max).map((x) => x.m);
}
const STOP = new Set(["the", "and", "for", "you", "this", "that", "with", "what", "please", "can"]);

export interface RecallResult {
  /** 要放进 user 消息的文字；没有可召回的就是 null */
  text: string | null;
  files: string[];
  via: "llm" | "keyword" | "none";
  error?: string;
}

export interface ExtractResult {
  saved: Memory[];
  forgotten: string[];
  skipped: string[];
}

export interface MemoryOptions {
  store?: MemoryStore;
  ask: SideQuery;
  maxRecall?: number;
  /** 一个会话里召回注入的总字节上限（Claude Code 是 60KB） */
  sessionBudget?: number;
  consolidateThreshold?: number;
}

export class MemoryManager {
  readonly store: MemoryStore;
  private ask: SideQuery;
  private maxRecall: number;
  private sessionBudget: number;
  readonly consolidateThreshold: number;
  private bytesInjected = 0;

  constructor(o: MemoryOptions) {
    this.store = o.store ?? new MemoryStore();
    this.ask = o.ask;
    this.maxRecall = o.maxRecall ?? 5;
    this.sessionBudget = o.sessionBudget ?? 60_000;
    this.consolidateThreshold = o.consolidateThreshold ?? 10;
  }

  /** system prompt 里的记忆部分：说明 + 索引（每个回合开始时重新生成） */
  systemSection(): string {
    const index = this.store.index();
    return `# Memory
You have a long-term memory that persists across sessions. Memories are saved automatically after each turn,
and the full text of relevant ones is attached to the user's message inside <memory> tags.
Treat memories as background from earlier sessions: the user's current message takes priority, and a memory may be outdated.
${index ? `Index of saved memories:\n${index}` : "No memories saved yet."}`;
  }

  /**
   * 回合开始时召回：选出和这句话相关的记忆，返回要放进 user 消息的文字。
   * 已经在上下文里的（之前召回过、还没被压缩掉的）不再重复注入。
   */
  async recall(query: string, history: Anthropic.MessageParam[]): Promise<RecallResult> {
    const inContext = JSON.stringify(history);
    const candidates = this.store.list().filter((m) => !inContext.includes(`<memory file=\\"${m.file}\\"`));
    if (!candidates.length) return { text: null, files: [], via: "none" };

    let picked: Memory[];
    let via: RecallResult["via"] = "llm";
    let error: string | undefined;
    try {
      const catalog = candidates.map((m, i) => `${i}: ${m.name} — ${m.description}`).join("\n");
      const reply = await this.ask(SELECT_SYSTEM, `User's current message:\n${query}\n\nMemory catalog:\n${catalog}`, "memory.select");
      const arr = parseJsonArray(reply);
      if (!arr) throw new Error(`could not parse selection: ${reply.slice(0, 80)}`);
      const idx = [...new Set(arr.filter((n): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) < candidates.length))];
      picked = idx.slice(0, this.maxRecall).map((i) => candidates[i]!);
    } catch (e) {
      error = (e as Error).message;
      via = "keyword";
      picked = keywordSelect(candidates, query, this.maxRecall);
    }

    const parts: string[] = [];
    const files: string[] = [];
    for (const m of picked) {
      const content = this.store.read(m.file);
      const size = Buffer.byteLength(content);
      if (this.bytesInjected + size > this.sessionBudget) break;
      this.bytesInjected += size;
      files.push(m.file);
      parts.push(`<memory file="${m.file}" type="${m.type}">\n${parseFrontmatter(content).body.trim()}\n</memory>`);
    }
    if (!parts.length) return { text: null, files: [], via: picked.length ? via : "none", ...(error ? { error } : {}) };
    return {
      text: `Relevant memories from earlier sessions (background only; the message after this block is what the user is asking now):\n${parts.join("\n")}`,
      files,
      via,
      ...(error ? { error } : {}),
    };
  }

  /** 回合结束后提取：dialogue 是最近几轮“用户原话 + 最终回答”的文字 */
  async extract(dialogue: string): Promise<ExtractResult> {
    const existing = this.store.list();
    const list = existing.length ? existing.map((m) => `- ${m.name} (${m.type}): ${m.description}`).join("\n") : "(none)";
    const reply = await this.ask(EXTRACT_SYSTEM, `Existing memories:\n${list}\n\nRecent dialogue:\n${dialogue.slice(-6000)}`, "memory.extract");
    const arr = parseJsonArray(reply);
    const result: ExtractResult = { saved: [], forgotten: [], skipped: [] };
    if (!arr) {
      result.skipped.push(`unparseable reply: ${reply.slice(0, 80)}`);
      return result;
    }
    for (const item of arr) {
      if (item && typeof item === "object" && typeof (item as { forget?: unknown }).forget === "string") {
        const name = (item as { forget: string }).forget;
        if (this.store.remove(name)) result.forgotten.push(name);
        else result.skipped.push(`forget ${name}: not found`);
        continue;
      }
      const d = validateDraft(item);
      if (typeof d === "string") result.skipped.push(d);
      else result.saved.push(this.store.write(d));
    }
    return result;
  }

  /** 文件数达到阈值时整理；没到阈值、模型返回不合法时什么都不改，返回 null */
  async consolidate(): Promise<{ before: number; after: number; backup: string } | null> {
    const all = this.store.list();
    if (all.length < this.consolidateThreshold) return null;
    const dump = all.map((m) => JSON.stringify({ name: m.name, type: m.type, description: m.description, body: m.body })).join("\n");
    const reply = await this.ask(CONSOLIDATE_SYSTEM, `Memories (newest first), one JSON object per line:\n${dump}`, "memory.consolidate");
    const arr = parseJsonArray(reply);
    if (!arr || !arr.length) return null;
    const drafts = arr.map(validateDraft);
    if (drafts.some((d) => typeof d === "string")) return null;
    const unique = new Map((drafts as MemoryDraft[]).map((d) => [slugify(d.name), d]));
    if (unique.size > all.length) return null; // 整理只能变少或持平
    const backup = this.store.replaceAll([...unique.values()]);
    return { before: all.length, after: unique.size, backup };
  }
}

/** 记下最近几轮“用户原话 + 最终回答”，给提取用（不受回合内压缩影响） */
export class DialogueLog {
  private turns: { user: string; assistant: string }[] = [];
  constructor(private keep = 3) {}
  add(user: string, assistant: string) {
    this.turns.push({ user, assistant });
    if (this.turns.length > this.keep) this.turns.shift();
  }
  text() {
    return this.turns.map((t) => `USER: ${t.user}\nASSISTANT: ${t.assistant.slice(0, 1500)}`).join("\n\n");
  }
}
