import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { inspectClassifiedRecords, memoryDigest, openClassifiedMemory, readMemorySource, replaceMemorySource, serializeMemory } from "./classified-memory.ts";
import { withMemoryWriteLock } from "./core-memory.ts";
import { scanMemoryDream, type DreamFinding } from "./memory-dream-scan.ts";

const MAX_AUDIT_BYTES = 2 * 1024 * 1024;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const sha = /^[a-f0-9]{64}$/;
const itemPattern = /^[a-f0-9]{24}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
type Plan = ReturnType<typeof scanMemoryDream> & { version: 1; scannedAt: string; workspace: string; memoryDir: string };
type Receipt = { version: 1; plan: string; item: string; at: string; priorSource: string; appliedRevision: string };

function canonicalDir(path: string): string {
  const actual = realpathSync(path);
  if (!lstatSync(actual).isDirectory()) throw new Error("体检路径必须是目录");
  return actual;
}

function auditDir(dir: string, create: boolean): string {
  for (const name of ["tmp", "memory-dream"]) {
    dir = join(dir, name);
    if (create) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    if (!lstatSync(dir).isDirectory()) throw new Error("体检审计目录不能是符号链接或目录联接");
  }
  return dir;
}

function readAudit<T>(path: string): T | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_AUDIT_BYTES) throw new Error("体检审计文件类型或大小无效");
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

// 先落盘再发布不可覆盖的文件。就算进程在条目改写前退出，也保留可审计的意图和原文。
function publishAudit(path: string, value: unknown): void {
  const source = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(source) > MAX_AUDIT_BYTES) throw new Error("体检结果过大，未发布审计文件");
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, source, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
    try { linkSync(temporary, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || JSON.stringify(readAudit(path)) !== JSON.stringify(value)) throw error;
    }
  } finally { rmSync(temporary, { force: true }); }
}

export function createMemoryDream(dir: string, workspace: string, now = new Date()) {
  const memoryDir = canonicalDir(dir);
  const project = canonicalDir(workspace);
  const plan: Plan = { version: 1, memoryDir, workspace: project, scannedAt: now.toISOString(), ...scanMemoryDream(memoryDir, project, now) };
  const id = memoryDigest(JSON.stringify(plan));
  const path = join(auditDir(memoryDir, true), `${id}.json`);
  publishAudit(path, plan);
  return { id, path, plan };
}

function readSelected(dir: string, planId: string, itemId: string) {
  if (!sha.test(planId) || !itemPattern.test(itemId)) throw new Error("提案或条目 ID 无效");
  const memoryDir = canonicalDir(dir);
  const audit = auditDir(memoryDir, false);
  const plan = readAudit<Plan>(join(audit, `${planId}.json`));
  if (!plan || plan.version !== 1 || plan.memoryDir !== memoryDir || !isAbsolute(plan.workspace) ||
      !Array.isArray(plan.findings) || memoryDigest(JSON.stringify(plan)) !== planId) throw new Error("提案不存在、已篡改或不属于此记忆目录");
  const item = plan.findings.find(finding => finding.id === itemId);
  if (item?.action !== "revoke" || !item.target.ref) throw new Error("条目只能人工核对，或不存在于所选提案");
  const root = openClassifiedMemory(memoryDir);
  if (!root) throw new Error("分类记忆目录未启用");
  return {
    memoryDir, root, plan, item, ref: item.target.ref,
    applied: join(audit, `apply-${planId}-${itemId}.json`),
    rolledBack: join(audit, `rollback-${planId}-${itemId}.json`),
  };
}

/** 供 Telegram 与通用状态输出使用：只包含统计计数与提案 ID，不外发本机路径或记忆正文。 */
export function summarizeMemoryDream(report: ReturnType<typeof createMemoryDream>): string {
  const { plan, id } = report;
  const applicable = plan.findings.filter(finding => finding.action === "revoke").length;
  return `记忆体检：扫描 ${plan.classifiedCount} 条分类记忆、${plan.legacySections} 段旧稿。发现 ${plan.findings.length} 项（可审核撤销 ${applicable}，仅核对 ${plan.findings.length - applicable}），异常 ${plan.diagnostics.length} 项。未修改记忆。\n提案 ID：${id}`;
}

/** 供本机 TUI 使用：在摘要下方列出前 8 条可读发现（含条目 ID 与标题），免去手工翻查 JSON。 */
export function formatMemoryDreamLocal(dir: string, report: ReturnType<typeof createMemoryDream>): string {
  const base = summarizeMemoryDream(report);
  const { findings } = report.plan;
  if (findings.length === 0) return `${base}\n本机报告：${report.path}`;
  const titles = new Map<string, string>();
  try {
    const root = openClassifiedMemory(dir);
    if (root) {
      for (const r of inspectClassifiedRecords(root).records) {
        titles.set(`${r.type}/${r.id}`, r.title);
      }
    }
  } catch {
    // 标题回查失败不影响报告主体展示
  }
  const preview = findings.slice(0, 8).map(f => {
    const refKey = f.target.ref ? `${f.target.ref.type}/${f.target.ref.id}` : f.target.path;
    const title = (f.target.ref ? titles.get(refKey) : undefined) ?? (f.target.section ? `第 ${f.target.section} 段` : "");
    return `  - [${f.kind}/${f.action}] ${refKey} (item=${f.id})${title ? ` — ${title}` : ""}`;
  });
  if (findings.length > 8) preview.push(`  … 其余 ${findings.length - 8} 项详见报告文件`);
  return `${base}\n${preview.join("\n")}\n本机报告：${report.path}`;
}

function verifyReceipt(receipt: Receipt, planId: string, itemId: string, item: DreamFinding) {
  if (receipt.version !== 1 || receipt.plan !== planId || receipt.item !== itemId ||
      !sha.test(receipt.appliedRevision) || typeof receipt.priorSource !== "string" ||
      memoryDigest(receipt.priorSource) !== item.target.revision) throw new Error("申请收据不完整或不匹配；未改动记忆");
}

export function applyMemoryDream(dir: string, planId: string, itemId: string, now = new Date()) {
  const selected = readSelected(dir, planId, itemId);
  const { root, plan, item, ref, memoryDir, applied, rolledBack } = selected;
  return withMemoryWriteLock(join(root, ".write.lock"), () => {
    const priorSource = readMemorySource(root, ref);
    const current = memoryDigest(priorSource);
    if (readAudit(rolledBack)) throw new Error("该提案已进入回滚；请重新体检");
    const receipt = readAudit<Receipt>(applied);
    if (receipt) {
      verifyReceipt(receipt, planId, itemId, item);
      if (current === receipt.appliedRevision) return { status: "already-applied", receipt: applied };
      throw new Error("存在未完成或已漂移的应用意图；请重新体检，不重放旧提案");
    }
    const age = now.getTime() - Date.parse(plan.scannedAt);
    if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) throw new Error("提案已过期；请重新体检");
    const fresh = scanMemoryDream(memoryDir, canonicalDir(plan.workspace), now);
    if (current !== ref.revision || !fresh.findings.some(finding => JSON.stringify(finding) === JSON.stringify(item))) {
      throw new Error("条目或核验依据已变化；请重新体检");
    }
    const record = inspectClassifiedRecords(root).records.find(candidate => candidate.type === ref.type &&
      candidate.id === ref.id && candidate.revision === ref.revision);
    if (!record || record.status === "revoked") throw new Error("条目不再处于可撤销状态");
    const next = serializeMemory({ ...record, status: "revoked", revision: randomUUID(), updated_at: now.toISOString() });
    publishAudit(applied, {
      version: 1, plan: planId, item: itemId, at: now.toISOString(), priorSource, appliedRevision: memoryDigest(next),
    } satisfies Receipt);
    replaceMemorySource(root, ref, next);
    return { status: "applied", receipt: applied };
  });
}

export function rollbackMemoryDream(dir: string, planId: string, itemId: string, now = new Date()) {
  const { root, item, ref, applied, rolledBack } = readSelected(dir, planId, itemId);
  return withMemoryWriteLock(join(root, ".write.lock"), () => {
    const receipt = readAudit<Receipt>(applied);
    if (!receipt) throw new Error("没有应用意图或收据；未改动记忆");
    verifyReceipt(receipt, planId, itemId, item);
    const current = memoryDigest(readMemorySource(root, ref));
    const rollback = readAudit(rolledBack);
    if (current === ref.revision && rollback) return { status: "already-rolled-back", receipt: rolledBack };
    if (current !== receipt.appliedRevision) throw new Error("当前条目与应用后版本不符；不会覆盖后续修改");
    if (!rollback) publishAudit(rolledBack, { version: 1, plan: planId, item: itemId, at: now.toISOString(), from: current, to: ref.revision });
    replaceMemorySource(root, { ...ref, revision: current }, receipt.priorSource);
    return { status: "rolled-back", receipt: rolledBack };
  });
}
