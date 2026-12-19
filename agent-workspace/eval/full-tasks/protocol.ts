import { makeEvalResult, ratio, type EvalCheckResult, type EvalResult } from '../../src/eval-protocol.ts';
import type { ModelCaseId } from './model-grade.ts';

export interface FullTaskRecord {
  id: ModelCaseId;
  model: string;
  status: 'pass' | 'fail' | 'infrastructure' | 'budget';
  reason: string;
  turns: number;
  elapsedMs: number;
  score?: { passed: boolean; checks: Record<string, boolean> };
  evidence?: unknown;
}

/**
 * 完整任务链路的协议映射。
 *
 * flow 只统计非终答检查；终答单独作为 answer 指标。两者都通过时整题才 pass。
 * infrastructure / budget 仍是 error，不能算作业务返工。
 */
export function fullTaskResult(record: FullTaskRecord, startedAt: string): EvalResult {
  const score = record.score;
  const entries = score ? Object.entries(score.checks) : [];
  const flow = entries.filter(([id]) => id !== 'answer');
  const checks: EvalCheckResult[] = entries.map(([id, passed]) => ({
    id,
    part: id === 'answer' ? 'answer' : 'evidence',
    passed,
    ...(passed ? {} : { reason: `未通过：${id}` }),
  }));
  const status = record.status === 'pass' ? 'pass' : record.status === 'fail' ? 'fail' : 'error';
  return makeEvalResult({
    suite: 'full-tasks',
    caseId: record.id,
    status,
    metrics: {
      flow: ratio(flow.filter(([, passed]) => passed).length, flow.length),
      answer: score?.checks.answer ? 1 : 0,
      passed: score?.passed ? 1 : 0,
    },
    checks,
    manual: [],
    error: status === 'error' ? record.reason : null,
    model: record.model,
    promptVersion: null,
    startedAt,
    durationMs: record.elapsedMs,
    evidence: { dir: null, manifest: null, replayable: false },
    details: record,
  });
}
