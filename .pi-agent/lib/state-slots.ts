// state-slots — L1 右脑状态槽（Single-Value KV 单值覆写）。
//
// 设计目的：
// - 把“当下有效但随时会变的状态事实”（如当前工作重心、代理模式、常用模型路由、工作分支偏好）
//   从 append-only 的向量记忆（mem0）中剥离出来，按 key 单值覆写，彻底杜绝新旧事实打架。
// - 权限与信任边界：
//   1. 自动推断（verified_by="inferred"）绝不静默覆盖尚未过期的用户确认槽位（verified_by="user"）；
//   2. 拒绝凭据、指令注入及交付状态机保留 key（task_status/delivery_status/goal_status 等），
//      状态槽只作认知线索，绝不替代 SQLite 任务状态与不可变收据；
//   3. 仅在当轮消息尾部动态注入，绝不混入 L0 冻结系统提示，保障 KV Cache 前缀稳定。
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { memoryWriteError, validateMemoryContent, withMemoryWriteLock } from "./core-memory.ts";

export type StateSlotVerifier = "user" | "inferred";

export interface StateSlot {
  key: string;
  value: string;
  scope: string | null;
  updated_at: string;
  expires_at: string | null;
  verified_by: StateSlotVerifier;
  source: string;
  revision: string;
}

interface StateSlotsStore {
  schema: 1;
  updatedAt: string;
  slots: Record<string, StateSlot>;
}

export interface UpsertStateSlotInput {
  key: string;
  value: string;
  scope?: string | null;
  expires_at?: string | null;
  verified_by?: StateSlotVerifier;
  source?: string;
}

export type UpsertStateSlotResult =
  | { success: true; changed: boolean; action: "created" | "updated" | "unchanged"; slot: StateSlot }
  | { success: false; blocked?: "protected-user-slot" | "reserved-key" | "invalid"; error: string };

export type DeleteStateSlotResult =
  | { success: true; deleted: boolean; key: string }
  | { success: false; error: string };

const MAX_SLOTS = 64;
const MAX_VALUE_CHARS = 240;
const MAX_SOURCE_CHARS = 64;
const MAX_FILE_BYTES = 128 * 1024;
const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RESERVED_DELIVERY_KEY = /^(?:task|goal|delivery|run|review|acceptance)[._-]?(?:status|state|result|accepted|delivered|receipt)$/i;

export function stateSlotsPath(dir: string): string {
  return join(dir, "state-slots.json");
}

function parseIsoTimestamp(value: string): number {
  const match = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!match) throw new Error("expires_at 必须为带时区的 ISO 8601 时间（含秒）");
  const calendar = new Date(`${match[1]}T${match[2]}Z`);
  const at = Date.parse(value);
  if (Number.isNaN(at) || Number.isNaN(calendar.getTime()) || calendar.toISOString().slice(0, 19) !== `${match[1]}T${match[2]}`) {
    throw new Error("expires_at 日期无效");
  }
  return at;
}

export function normalizeSlotKey(raw: string): string {
  return (raw || "").trim().toLowerCase();
}

function normalizeScope(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (!isAbsolute(trimmed)) throw new Error("scope 必须是绝对路径或留空（全局）");
  return resolve(trimmed);
}

function scopeApplies(slotScope: string | null, cwd?: string): boolean {
  if (!slotScope) return true;
  if (!cwd || !isAbsolute(cwd)) return false;
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const rel = relative(norm(slotScope), norm(cwd));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

export function isSlotExpired(slot: Pick<StateSlot, "expires_at">, nowMs = Date.now()): boolean {
  if (!slot.expires_at) return false;
  const at = Date.parse(slot.expires_at);
  return Number.isNaN(at) ? true : at <= nowMs;
}

function slotRevision(key: string, value: string, scope: string | null, expiresAt: string | null, verifiedBy: StateSlotVerifier): string {
  return createHash("sha256")
    .update(JSON.stringify([key, value, scope, expiresAt, verifiedBy]))
    .digest("hex")
    .slice(0, 16);
}

function readStore(dir: string): { store: StateSlotsStore; corrupt: boolean; error?: string } {
  const path = stateSlotsPath(dir);
  if (!existsSync(path)) {
    return { store: { schema: 1, updatedAt: "", slots: {} }, corrupt: false };
  }
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      return { store: { schema: 1, updatedAt: "", slots: {} }, corrupt: true, error: "state-slots.json 文件类型或大小无效" };
    }
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StateSlotsStore>;
    if (!parsed || parsed.schema !== 1 || !parsed.slots || typeof parsed.slots !== "object" || Array.isArray(parsed.slots)) {
      return { store: { schema: 1, updatedAt: "", slots: {} }, corrupt: true, error: "state-slots.json 结构或 schema 版本无效" };
    }
    const cleanSlots: Record<string, StateSlot> = {};
    for (const [k, v] of Object.entries(parsed.slots)) {
      if (!v || typeof v !== "object") continue;
      const slot = v as Partial<StateSlot>;
      const key = normalizeSlotKey(typeof slot.key === "string" ? slot.key : k);
      if (!KEY_PATTERN.test(key) || typeof slot.value !== "string" || !slot.value.trim()) continue;
      cleanSlots[key] = {
        key,
        value: slot.value.trim(),
        scope: typeof slot.scope === "string" && slot.scope.trim() ? slot.scope : null,
        updated_at: typeof slot.updated_at === "string" ? slot.updated_at : new Date(0).toISOString(),
        expires_at: typeof slot.expires_at === "string" && slot.expires_at.trim() ? slot.expires_at : null,
        verified_by: slot.verified_by === "user" ? "user" : "inferred",
        source: typeof slot.source === "string" && slot.source.trim() ? slot.source.trim() : "unknown",
        revision: typeof slot.revision === "string" && slot.revision ? slot.revision : slotRevision(key, slot.value.trim(), slot.scope ?? null, slot.expires_at ?? null, slot.verified_by === "user" ? "user" : "inferred"),
      };
    }
    return {
      store: {
        schema: 1,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
        slots: cleanSlots,
      },
      corrupt: false,
    };
  } catch (error) {
    return {
      store: { schema: 1, updatedAt: "", slots: {} },
      corrupt: true,
      error: (error as Error).message,
    };
  }
}

function writeStoreAtomic(dir: string, store: StateSlotsStore): void {
  const path = stateSlotsPath(dir);
  const tmpPath = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(store, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(tmpPath, path);
  } finally {
    try { rmSync(tmpPath, { force: true }); } catch { /* already renamed */ }
  }
}

/**
 * 单值覆写写入状态槽（原子落盘 + 写锁）。
 * 关键保护：verified_by="inferred" 不能静默覆盖未过期的 verified_by="user" 槽位。
 */
export function upsertStateSlot(
  dir: string,
  input: UpsertStateSlotInput,
  now = new Date(),
): UpsertStateSlotResult {
  const key = normalizeSlotKey(input.key);
  if (!KEY_PATTERN.test(key)) {
    return { success: false, blocked: "invalid", error: "key 须为 1..64 位小写字母/数字及 ._- 字符，且以字母或数字开头" };
  }
  if (RESERVED_DELIVERY_KEY.test(key)) {
    return { success: false, blocked: "reserved-key", error: `保留键 ${key} 不得写入状态槽；任务与交付状态以任务库和收据为准` };
  }
  const value = (input.value ?? "").replace(/\s+/g, " ").trim();
  if (!value) {
    return { success: false, blocked: "invalid", error: "value 不能为空" };
  }
  if (value.length > MAX_VALUE_CHARS) {
    return { success: false, blocked: "invalid", error: `value 超过 ${MAX_VALUE_CHARS} 字符上限` };
  }
  try {
    validateMemoryContent(value);
    if (/<\/?state-slots>/i.test(value)) {
      throw new Error("内容含非法 state-slots 标签");
    }
  } catch (error) {
    return { success: false, blocked: "invalid", error: (error as Error).message };
  }

  let scope: string | null;
  let expiresAt: string | null = null;
  try {
    scope = normalizeScope(input.scope);
    if (input.expires_at !== undefined && input.expires_at !== null && input.expires_at.trim() !== "") {
      const trimmedExp = input.expires_at.trim();
      parseIsoTimestamp(trimmedExp);
      expiresAt = trimmedExp;
    }
  } catch (error) {
    return { success: false, blocked: "invalid", error: (error as Error).message };
  }

  const verifiedBy: StateSlotVerifier = input.verified_by === "user" ? "user" : "inferred";
  const source = (input.source ?? "unknown").replace(/\s+/g, " ").trim().slice(0, MAX_SOURCE_CHARS) || "unknown";
  const nowIso = now.toISOString();
  const nowMs = now.getTime();

  try {
    mkdirSync(dir, { recursive: true });
    return withMemoryWriteLock(`${stateSlotsPath(dir)}.lock`, () => {
      const { store, corrupt, error } = readStore(dir);
      if (corrupt) {
        return { success: false, error: `状态槽文件损坏，已拒写以防覆盖现场: ${error ?? "unknown"}` };
      }

      const existing = store.slots[key];
      const existingActive = existing && !isSlotExpired(existing, nowMs);
      // 权限护栏：自动推断不得静默覆盖当前有效的用户确认槽位。
      if (existingActive && existing.verified_by === "user" && verifiedBy === "inferred") {
        return {
          success: false,
          blocked: "protected-user-slot",
          error: `状态槽 ${key} 已由用户确认，自动推断不得静默覆盖；如需变更请由用户确认后用 verified_by=user 更新`,
        };
      }

      // 清理已过期槽位，防止长期积压触发上限
      for (const [k, s] of Object.entries(store.slots)) {
        if (k !== key && isSlotExpired(s, nowMs)) delete store.slots[k];
      }
      if (!existing && Object.keys(store.slots).length >= MAX_SLOTS) {
        return { success: false, blocked: "invalid", error: `状态槽数量已达上限 (${MAX_SLOTS})，请先删除旧槽位` };
      }

      const revision = slotRevision(key, value, scope, expiresAt, verifiedBy);
      if (existingActive && existing.revision === revision) {
        return { success: true, changed: false, action: "unchanged", slot: existing };
      }

      const nextSlot: StateSlot = {
        key,
        value,
        scope,
        updated_at: nowIso,
        expires_at: expiresAt,
        verified_by: verifiedBy,
        source,
        revision,
      };
      store.slots[key] = nextSlot;
      store.updatedAt = nowIso;
      writeStoreAtomic(dir, store);
      return {
        success: true,
        changed: true,
        action: existing ? "updated" : "created",
        slot: nextSlot,
      };
    });
  } catch (error) {
    return memoryWriteError(error);
  }
}

export function deleteStateSlot(dir: string, rawKey: string, now = new Date()): DeleteStateSlotResult {
  const key = normalizeSlotKey(rawKey);
  if (!KEY_PATTERN.test(key)) {
    return { success: false, error: "key 格式无效" };
  }
  try {
    if (!existsSync(stateSlotsPath(dir))) {
      return { success: true, deleted: false, key };
    }
    return withMemoryWriteLock(`${stateSlotsPath(dir)}.lock`, () => {
      const { store, corrupt, error } = readStore(dir);
      if (corrupt) return { success: false, error: `状态槽文件损坏，未删除: ${error ?? "unknown"}` };
      if (!(key in store.slots)) return { success: true, deleted: false, key };
      delete store.slots[key];
      store.updatedAt = now.toISOString();
      writeStoreAtomic(dir, store);
      return { success: true, deleted: true, key };
    });
  } catch (error) {
    return memoryWriteError(error);
  }
}

/**
 * 读取当前有效且适用于 cwd 的状态槽列表（用户确认优先，其次按更新时间倒序）。
 * 文件损坏时返回 corrupt=true 和空列表，便于上层在 /memory-status 报告 degraded 而不阻断对话。
 */
export function loadActiveStateSlots(
  dir: string,
  cwd?: string,
  nowMs = Date.now(),
): {
  slots: StateSlot[];
  totalStored: number;
  expiredCount: number;
  userCount: number;
  inferredCount: number;
  corrupt: boolean;
  error?: string;
} {
  const { store, corrupt, error } = readStore(dir);
  if (corrupt) {
    return { slots: [], totalStored: 0, expiredCount: 0, userCount: 0, inferredCount: 0, corrupt: true, error };
  }
  const all = Object.values(store.slots);
  let expiredCount = 0;
  const active: StateSlot[] = [];
  for (const slot of all) {
    if (isSlotExpired(slot, nowMs)) {
      expiredCount += 1;
      continue;
    }
    if (!scopeApplies(slot.scope, cwd)) continue;
    active.push(slot);
  }
  active.sort((a, b) => {
    if (a.verified_by !== b.verified_by) return a.verified_by === "user" ? -1 : 1;
    return Date.parse(b.updated_at) - Date.parse(a.updated_at);
  });
  const userCount = active.filter((s) => s.verified_by === "user").length;
  return {
    slots: active,
    totalStored: all.length,
    expiredCount,
    userCount,
    inferredCount: active.length - userCount,
    corrupt: false,
  };
}

/**
 * 渲染当轮尾部动态注入的 <state-slots> 区块（严格控条数与总字节，无有效槽位返回空串）。
 * 注意：此块只附加在当轮动态消息尾部，绝不拼进 L0 系统提示词，以保护 KV Cache 冻结前缀。
 */
export function renderStateSlotsBlock(
  slots: StateSlot[],
  opts: { maxItems?: number; maxTotalChars?: number } = {},
): { block: string; included: number; omitted: number } {
  if (slots.length === 0) return { block: "", included: 0, omitted: 0 };
  const maxItems = opts.maxItems ?? 12;
  const maxTotalChars = opts.maxTotalChars ?? 1500;
  const lines: string[] = [];
  let totalChars = 0;
  for (const slot of slots) {
    if (lines.length >= maxItems) break;
    const tag = slot.verified_by === "user" ? "用户确认" : "推断";
    const date = slot.updated_at.slice(0, 10);
    const scopeHint = slot.scope ? " [项目]" : "";
    const line = `- ${slot.key} = ${slot.value}（${tag} ${date}${scopeHint}）`;
    if (lines.length > 0 && totalChars + line.length + 1 > maxTotalChars) break;
    lines.push(line);
    totalChars += line.length + 1;
  }
  if (lines.length === 0) return { block: "", included: 0, omitted: slots.length };
  const omitted = Math.max(0, slots.length - lines.length);
  const omitNote = omitted > 0 ? `\n（另有 ${omitted} 条未展开，可用 state_slot list 查看）` : "";
  const block =
    `\n\n<state-slots>\n${lines.join("\n")}${omitNote}\n</state-slots>\n` +
    `以上为当前可变状态槽（单值最新，仅作上下文线索）；任务执行、验收与送达状态一律以任务库与收据为准。`;
  return { block, included: lines.length, omitted };
}
