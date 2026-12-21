/** Main-agent acceptance follows the upstream task_protocol/relay responsibility split.
 * Structured criteria and leased review attempts are local Windows-workbench additions.
 * Evidence proves recorded checks, not that a model's business judgment is correct.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

/** 当前唯一验收策略：由主 Agent 实际检查执行产物。 */
export type ReviewStrategy = 'main-pi-review';
export interface ReviewPolicy { strategy: ReviewStrategy; version: number; standardsVersion: number; reason: string }
export interface ReviewCriterion { id?: string; text: string; method?: string; required?: boolean }
export interface ReviewItem {
  id: string; status: 'passed' | 'failed' | 'unknown'; method: string; summary: string; references: string[];
}
export interface GoalReview {
  goalId: string; runId: string; policyVersion: number; standardsVersion: number;
  artifactHash: string; items: ReviewItem[];
}
/** 主 Agent 的整体判断与实际证据；不伪造逐项检查结论。 */
export interface GoalVerdict extends Omit<GoalReview, 'items'> { passed: boolean; evidence: string }
export type MainGoalReview = GoalReview | GoalVerdict;
export interface ReviewOwner { sessionId: string; generation: string }
export interface ReviewClaim {
  token: string; goalId: string; runId: string; owner: ReviewOwner; untilMs: number;
  policyVersion: number; standardsVersion: number; artifactHash: string; recordPath: string;
}
export function reviewHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function validateReviewItems(criteria: ReviewCriterion[], items: ReviewItem[]): 'passed' | 'failed' | 'unknown' {
  if (!Array.isArray(items) || items.length !== criteria.length) throw Error('验收标准缺项或多项');
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || seen.has(item.id) || !criteria.some(c => c.id === item.id)) throw Error('重复或不存在的验收 item ID');
    seen.add(item.id);
    if (!['passed', 'failed', 'unknown'].includes(item.status) || !item.method?.trim() || !item.summary?.trim() ||
      !Array.isArray(item.references) || !item.references.length) throw Error('逐项验收必须有状态、实际检查方法、摘要和证据引用');
  }
  const required = criteria.filter(c => c.required !== false).map(c => items.find(i => i.id === c.id)!);
  // Uncertainty is never charged as business rework, even alongside a failed check.
  if (required.some(i => i.status === 'unknown')) return 'unknown';
  return required.some(i => i.status === 'failed') ? 'failed' : 'passed';
}
export function reviewReferences(items: ReviewItem[]): Array<{ path: string; sha256: string }> {
  return evidenceReferences(items.flatMap(i => i.references));
}
export function evidenceReferences(paths: string[]): Array<{ path: string; sha256: string }> {
  return [...new Set(paths)].map(path => {
    const {sha256}=readReviewEvidence(path);
    return {path,sha256};
  });
}
/** 同一次读取生成正文和摘要，保证验收记录引用的是同一份证据。 */
export function readReviewEvidence(path:string): {path:string;sha256:string;text:string} {
  if (!isAbsolute(path)) throw Error('验收引用必须是绝对文件路径');
  const bytes=readFileSync(path);
  if (!bytes.length) throw Error('验收证据引用不能为空');
  return {path,sha256:createHash('sha256').update(bytes).digest('hex'),text:bytes.toString('utf8')};
}
/** Publish before SQLite commit; retries may only reuse identical bytes. */
export function publishReview(path: string, record: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const bytes = JSON.stringify(record);
  if (existsSync(path)) {
    if (readFileSync(path, 'utf8') !== bytes) throw Error('不可变验收记录冲突');
    return;
  }
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, 'wx');
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(temp, path); }
  catch (error) {
    if (!existsSync(path) || readFileSync(path, 'utf8') !== bytes) throw error;
  } finally { unlinkSync(temp); }
}
