import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { EvidenceRunner } from '../evidence-runner.ts';
import { canonicalPath } from '../fs-paths.mjs';
import { reviewHash } from '../goal-review.ts';
import { readHerdrExecution } from '../herdr-execution-evidence.ts';
import { inheritanceProblem } from '../result-contract.mjs';
import { gitSourceSnapshot, gitSourceSnapshotAsync } from '../run-files.mjs';
import type { DeliveryContext } from './context.ts';
import type { ActiveRun, ArtifactEvidence, ContinuationReport, StoredRunEvidence } from './types.ts';

export function snapshot(path: string): ArtifactEvidence | { path: string; missing: true } {
  const absolute = resolve(path);
  if (!existsSync(absolute)) return { path: absolute, missing: true };
  return fileEvidence(absolute);
}

export function evidenceFor(path: string, baselineJson: string): ArtifactEvidence {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new Error(`产物不存在：${absolute}`);
  const current = fileEvidence(absolute);
  const baseline = JSON.parse(baselineJson) as Array<ArtifactEvidence | { path: string; missing: true }>;
  const before = baseline.find((item) => item.path === absolute);
  if (before && !("missing" in before) && before.sha256 === current.sha256) {
    throw new Error(`产物没有发生变化：${absolute}`);
  }
  return current;
}

export function fileEvidence(path: string): ArtifactEvidence {
  const fileStat = statSync(path);
  if (!fileStat.isFile()) throw new Error(`产物必须是文件：${path}`);
  return {
    path,
    size: fileStat.size,
    modifiedAt: fileStat.mtime.toISOString(),
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
  };
}

export async function fileEvidenceAsync(path: string): Promise<ArtifactEvidence> {
  const fileStat = await stat(path);
  if (!fileStat.isFile()) throw new Error(`产物必须是文件：${path}`);
  return {
    path,
    size: fileStat.size,
    modifiedAt: fileStat.mtime.toISOString(),
    sha256: createHash("sha256").update(await readFile(path)).digest("hex"),
  };
}

export function assertRunReceipts(ctx: DeliveryContext, goalId: string, run: ActiveRun, stored: StoredRunEvidence): void {
  if (run.agent === 'pi-runner') {
    if (!stored.runnerReceipt) throw Error('缺少 Coder 收据');
    new EvidenceRunner().read({ dir: dirname(stored.runnerReceipt), taskId: goalId, runId: run.id, phase: 'coder' });
  }
  if (run.agent === 'herdr-agent') {
    if (!stored.herdrReceipt || stored.runnerReceipt) throw Error('Missing registered Herdr result evidence');
    readHerdrExecution(ctx.db, stored.herdrReceipt, goalId, run.id);
  }
}

export function assertArtifacts(ctx: DeliveryContext, goalId: string): void {
  const stored = ctx.getActiveRunEvidence(goalId);
  const run = ctx.getActiveRun(goalId);
  assertRunReceipts(ctx, goalId, run, stored);
  if (stored.sourceSnapshot && (!run.workspace ||
    reviewHash(gitSourceSnapshot(run.workspace)) !== reviewHash(stored.sourceSnapshot))) {
    throw Error('源码快照变化，旧验收失效；需核对并创建新 run');
  }
  for (const expected of stored.artifacts) {
    const actual = fileEvidence(expected.path);
    if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) throw Error('产物变化，旧验收失效；需核对并创建新 run');
  }
}

/** 与 assertArtifacts 完全等价的非阻塞异步核验（异步 Git 快照 + 异步文件哈希）。 */
export async function assertArtifactsAsync(ctx: DeliveryContext, goalId: string): Promise<void> {
  const stored = ctx.getActiveRunEvidence(goalId);
  const run = ctx.getActiveRun(goalId);
  assertRunReceipts(ctx, goalId, run, stored);
  if (stored.sourceSnapshot) {
    if (!run.workspace || reviewHash(await gitSourceSnapshotAsync(run.workspace)) !== reviewHash(stored.sourceSnapshot)) {
      throw Error('源码快照变化，旧验收失效；需核对并创建新 run');
    }
  }
  for (const expected of stored.artifacts) {
    const actual = await fileEvidenceAsync(expected.path);
    if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) throw Error('产物变化，旧验收失效；需核对并创建新 run');
  }
}

/**
 * 原样继承必须保持核查哈希；明确允许修订的文件以当前 run 的收据和实际哈希重新验收。
 * 两种模式都在登记及启动前核对旧快照，未声明继承的旧文件仍须真实变化。
 */
export function assertContinuationArtifacts(ctx: DeliveryContext, goalId: string, runId: string, artifacts: ArtifactEvidence[]): void {
  const continuation = ctx.continuationForRun(goalId, runId);
  if (!continuation) throw new Error('缺少本次基础设施续作记录，不能提交');
  // 报告与收据里的路径可能一边是短名、一边是长路径；按系统最终路径对齐。
  const inherited = new Map(continuation.report.inheritance.map(item => [canonicalPath(item.path), item]));
  const parent = new Map((continuation.report.parentFiles ?? []).map(item => [canonicalPath(item.path), item.sha256]));
  for (const artifact of artifacts) {
    const path = canonicalPath(artifact.path);
    const declared = inherited.get(path);
    if (declared !== undefined) {
      const problem = inheritanceProblem(declared, artifact);
      if (problem) throw new Error(problem);
      continue;
    }
    if (parent.has(path) && parent.get(path) === artifact.sha256) {
      throw new Error(`产物与上一轮完全相同，且未声明为继承：${artifact.path}`);
    }
  }
}

/** 继承清单必须指向工作区内的真实文件，且内容与核查记录一致。 */
export function assertInheritance(inheritance: ContinuationReport['inheritance'], workspace: string): void {
  if (!isAbsolute(workspace)) throw new Error('核查报告工作区必须是绝对路径');
  const root = canonicalPath(workspace);
  const paths = new Set<string>();
  for (const item of inheritance) {
    const path = canonicalPath(item.path);
    if (item.mode !== undefined && item.mode !== 'preserve' && item.mode !== 'revise') throw new Error(`继承产物模式无效：${item.path}`);
    if (paths.has(path)) throw new Error(`继承产物重复声明：${item.path}`);
    paths.add(path);
    const rel = relative(root, path);
    if (!path || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`继承产物不在工作区内：${item.path}`);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`继承产物不存在：${item.path}`);
    const current = fileEvidence(path);
    if (current.sha256 !== item.sha256 || current.size !== item.size) throw new Error(`继承产物内容已变化：${item.path}`);
  }
}
