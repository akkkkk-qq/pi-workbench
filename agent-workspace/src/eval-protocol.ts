/**
 * 评测结果协议：所有套件共用的单题结果格式。
 *
 * 协议只规定“跑完一题必须留下什么”，不包含判分逻辑。各 runner 仍使用自己的
 * grader；Promptfoo、eval:all 和 CI 只消费这里的字段，避免每加一套评测就新增
 * 一种结果格式。
 */

export const EVAL_PROTOCOL_VERSION = 1 as const;

export type EvalSuite = 'fixed-decision' | 'workbench' | 'full-tasks' | 'harness' | 'memory';
export type EvalStatus = 'pass' | 'fail' | 'error' | 'needs_review' | 'skipped';
export type EvalCheckPart = 'assertion' | 'action' | 'answer' | 'evidence';
export type EvalManualVerdict = 'pass' | 'fail' | null;

export interface EvalCheckResult {
  id: string;
  part: EvalCheckPart;
  passed: boolean;
  reason?: string;
}

export interface EvalManualResult {
  id: string;
  question: string;
  verdict: EvalManualVerdict;
}

export interface EvalEvidenceRef {
  /** 本次运行的证据目录；单题 JSON 模式没有持久目录时为 null。 */
  dir: string | null;
  /** 证据清单文件名；不适用时为 null。 */
  manifest: string | null;
  /** 是否能用现有证据离线回放。 */
  replayable: boolean;
}

export interface EvalResult {
  protocolVersion: typeof EVAL_PROTOCOL_VERSION;
  suite: EvalSuite;
  caseId: string;
  status: EvalStatus;
  /** 0..1 的分数；键名由套件约定，跨套件只保证形状一致。 */
  metrics: Record<string, number>;
  checks: EvalCheckResult[];
  manual: EvalManualResult[];
  /** 仅基础设施、预算或协议错误填写；业务失败仍用 status=fail。 */
  error: string | null;
  model: string | null;
  promptVersion: string | null;
  startedAt: string;
  durationMs: number;
  evidence: EvalEvidenceRef;
  /** 套件自己的诊断数据；不得用于判定通过与否。 */
  details?: unknown;
}

export interface EvalBatch {
  protocolVersion: typeof EVAL_PROTOCOL_VERSION;
  kind: 'batch';
  results: EvalResult[];
}

const SUITES = new Set<EvalSuite>(['fixed-decision', 'workbench', 'full-tasks', 'harness', 'memory']);
const STATUSES = new Set<EvalStatus>(['pass', 'fail', 'error', 'needs_review', 'skipped']);
const PARTS = new Set<EvalCheckPart>(['assertion', 'action', 'answer', 'evidence']);
const VERDICTS = new Set<EvalManualVerdict>(['pass', 'fail', null]);

function invalid(path: string, message: string): never {
  throw new Error(`评测结果协议无效：${path} ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 协议是运行时边界：任何外部子进程返回的 JSON 都必须先过这里。 */
export function validateEvalResult(value: unknown): asserts value is EvalResult {
  if (!isRecord(value)) invalid('$', '必须是对象');
  if (value.protocolVersion !== EVAL_PROTOCOL_VERSION) invalid('protocolVersion', `必须是 ${EVAL_PROTOCOL_VERSION}`);
  if (!SUITES.has(value.suite as EvalSuite)) invalid('suite', '必须是已注册的评测套件名');
  if (typeof value.caseId !== 'string' || !value.caseId.trim()) invalid('caseId', '必须是非空字符串');
  if (!STATUSES.has(value.status as EvalStatus)) invalid('status', '未知状态');
  if (!isRecord(value.metrics)) invalid('metrics', '必须是对象');
  for (const [key, score] of Object.entries(value.metrics)) {
    if (!Number.isFinite(score) || (score as number) < 0 || (score as number) > 1) invalid(`metrics.${key}`, '必须是 0..1 的数字');
  }
  if (!Array.isArray(value.checks)) invalid('checks', '必须是数组');
  value.checks.forEach((check, index) => {
    if (!isRecord(check)) invalid(`checks[${index}]`, '必须是对象');
    if (typeof check.id !== 'string' || !check.id.trim()) invalid(`checks[${index}].id`, '必须是非空字符串');
    if (!PARTS.has(check.part as EvalCheckPart)) invalid(`checks[${index}].part`, '未知检查环节');
    if (typeof check.passed !== 'boolean') invalid(`checks[${index}].passed`, '必须是布尔值');
    if (check.reason !== undefined && typeof check.reason !== 'string') invalid(`checks[${index}].reason`, '必须是字符串');
  });
  if (!Array.isArray(value.manual)) invalid('manual', '必须是数组');
  value.manual.forEach((check, index) => {
    if (!isRecord(check)) invalid(`manual[${index}]`, '必须是对象');
    if (typeof check.id !== 'string' || !check.id.trim()) invalid(`manual[${index}].id`, '必须是非空字符串');
    if (typeof check.question !== 'string' || !check.question.trim()) invalid(`manual[${index}].question`, '必须是非空字符串');
    if (!VERDICTS.has(check.verdict as EvalManualVerdict)) invalid(`manual[${index}].verdict`, '必须是 pass、fail 或 null');
  });
  if (value.error !== null && typeof value.error !== 'string') invalid('error', '必须是字符串或 null');
  if (value.model !== null && typeof value.model !== 'string') invalid('model', '必须是字符串或 null');
  if (value.promptVersion !== null && typeof value.promptVersion !== 'string') invalid('promptVersion', '必须是字符串或 null');
  if (typeof value.startedAt !== 'string' || Number.isNaN(Date.parse(value.startedAt))) invalid('startedAt', '必须是可解析的时间');
  if (!Number.isFinite(value.durationMs) || (value.durationMs as number) < 0) invalid('durationMs', '必须是非负数字');
  if (!isRecord(value.evidence)) invalid('evidence', '必须是对象');
  if (value.evidence.dir !== null && typeof value.evidence.dir !== 'string') invalid('evidence.dir', '必须是字符串或 null');
  if (value.evidence.manifest !== null && typeof value.evidence.manifest !== 'string') invalid('evidence.manifest', '必须是字符串或 null');
  if (typeof value.evidence.replayable !== 'boolean') invalid('evidence.replayable', '必须是布尔值');
}

export function validateEvalBatch(value: unknown): asserts value is EvalBatch {
  if (!isRecord(value)) invalid('$', '批量结果必须是对象');
  if (value.protocolVersion !== EVAL_PROTOCOL_VERSION) invalid('protocolVersion', `必须是 ${EVAL_PROTOCOL_VERSION}`);
  if (value.kind !== 'batch') invalid('kind', '必须是 batch');
  if (!Array.isArray(value.results)) invalid('results', '必须是数组');
  value.results.forEach(validateEvalResult);
}

export function ratio(passed: number, total: number): number {
  return total > 0 ? passed / total : 0;
}

/** 单题退出码：error=2，fail=1；pass、needs_review、skipped 都不阻断。 */
export function exitCodeForResult(result: EvalResult): 0 | 1 | 2 {
  return result.status === 'error' ? 2 : result.status === 'fail' ? 1 : 0;
}

export function exitCodeForResults(results: EvalResult[]): 0 | 1 | 2 {
  return results.some(result => result.status === 'error') ? 2
    : results.some(result => result.status === 'fail') ? 1 : 0;
}

/** 构造并立即校验，避免 runner 写出字段缺失的半成品。 */
export function makeEvalResult(input: Omit<EvalResult, 'protocolVersion'>): EvalResult {
  const result = { protocolVersion: EVAL_PROTOCOL_VERSION, ...input } as EvalResult;
  validateEvalResult(result);
  return result;
}
