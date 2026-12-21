// One result contract for finite coder workers.
//
// It is deliberately a small pure-ish module so the *same* rules run in three
// places: the worker's own pre-exit self-check (`check-result.mjs`), the
// supervisor's post-exit validation, and the tests. Every violation must name the
// exact field: a worker that is still running can only correct itself if the
// message says which field is wrong and what shape is expected. Exit code 0, a
// written report, or non-empty stdout are never treated as success.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { artifact } from './run-files.mjs';
import { canonicalPath } from './fs-paths.mjs';

/** Human-readable runtime type, so a message can say "当前是数组". */
export function typeName(value) {
  if (Array.isArray(value)) return '数组';
  if (value === null) return 'null';
  return typeof value;
}

/**
 * 只归一表述方式，不放宽证据要求：`summary` 写成字符串数组时按行合并，
 * 让一个本来正确的完成结果不必因为格式整轮重跑。身份、产物和 reason 一律不动。
 * worker 自检与 supervisor 读同一份结果，必须在同一处归一，避免两边判定不一致。
 */
export function normalizeBusiness(business) {
  if (!business || typeof business !== 'object' || Array.isArray(business)) return business;
  if (Array.isArray(business.summary) && business.summary.length > 0 &&
    business.summary.every(item => typeof item === 'string')) {
    business.summary = business.summary.join('\n');
  }
  return business;
}

const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0;

/**
 * 执行者可以声明的失败类别。`error` 是通用失败；其余沿用上游 Python 协议的边界分类，
 * 便于主 Agent 区分「做不了」的具体原因（读失败、网络、时间/页面预算耗尽）。
 */
export const FAILURE_REASONS = new Set(['error', 'read_error', 'http_error', 'time_budget', 'page_budget', 'budget_exhausted']);

/**
 * 识别「执行者主动声明无法完成」的结果形态。
 *
 * 这不是成功收据：调用方必须按失败处理，绝不能据此认定目标达成。但它属于契约内的合法结果，
 * 否则 worker 的真实原因会被压成一条“格式错误”，人工核对时只能看到校验噪音。
 * reason 缺省时按通用 `error` 处理（旧提示词教 worker“只写 error”，这两种写法都要能用）。
 */
function failureDeclaration(business) {
  const error = business.error;
  if (typeof error !== 'string' || !error.trim()) return undefined;
  const reason = business.reason;
  if (reason === undefined || reason === null) return { reason: 'error', error: error.trim() };
  if (typeof reason === 'string' && FAILURE_REASONS.has(reason)) return { reason, error: error.trim() };
  return undefined;
}

/**
 * Validates one worker result JSON against the contract for its phase.
 * `expected` carries run identity, not politeness: a result for another run must
 * never be able to stand in for this one.
 *
 * 返回 `{ ok, errors, declined? }`：`declined` 存在表示这是一份身份匹配的失败声明，
 * 契约本身不认为它有格式错误，但调用方必须把它当作失败收据处理。
 */
export function validateBusiness(phase, business, expected = {}) {
  const errors = [];
  if (!business || typeof business !== 'object' || Array.isArray(business)) {
    return { ok: false, errors: [`根节点必须是 JSON 对象（当前是${typeName(business)}）`] };
  }
  for (const key of ['taskId', 'runId']) {
    if (!isNonEmptyString(business[key])) errors.push(`${key}: 必须是非空字符串（当前是${typeName(business[key])}）`);
    else if (expected[key] && business[key] !== expected[key]) {
      errors.push(`${key}: 必须等于本次运行的 ${JSON.stringify(expected[key])}（当前 ${JSON.stringify(business[key])}）`);
    }
  }
  // 身份不匹配的结果不能借失败声明蒙混过关：只有身份校验通过时才承认失败形态。
  if (!errors.length) {
    const declined = failureDeclaration(business);
    if (declined) return { ok: false, errors, declined };
  }
  if (business.reason !== 'goal_complete') {
    errors.push(`reason: 必须是 "goal_complete"（当前 ${JSON.stringify(business.reason ?? null)}）`);
  }
  if (business.error !== undefined && business.error !== null && business.error !== '') {
    errors.push(`error: 成功结果不能带 error 字段；无法完成时写 {reason:"error"|"read_error"|"http_error"|"time_budget"|"page_budget"|"budget_exhausted", error:"具体原因"}（taskId/runId 仍须匹配）`);
  }
  if (phase === 'coder') {
    if (!isNonEmptyString(business.summary)) {
      errors.push(`summary: 必须是单个字符串（当前是${typeName(business.summary)}）${Array.isArray(business.summary) ? '；请用 \\n 连接为一段文字，不要提交数组' : ''}`);
    }
    if (!Array.isArray(business.artifacts) || business.artifacts.length === 0) {
      errors.push(`artifacts: 必须是非空数组（当前是${typeName(business.artifacts)}）`);
    } else {
      business.artifacts.forEach((item, index) => {
        if (!isNonEmptyString(item)) errors.push(`artifacts[${index}]: 必须是非空字符串路径（当前是${typeName(item)}）`);
      });
    }
    if (business.checks !== undefined) {
      if (!Array.isArray(business.checks)) errors.push(`checks: 若提供必须是数组（当前是${typeName(business.checks)}）`);
      else business.checks.forEach((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push(`checks[${index}]: 必须是对象 {name, passed, details}`); return; }
        if (!isNonEmptyString(item.name)) errors.push(`checks[${index}].name: 必须是非空字符串（当前是${typeName(item.name)}）`);
        if (typeof item.passed !== 'boolean') errors.push(`checks[${index}].passed: 必须是布尔值（当前是${typeName(item.passed)}）`);
        if (item.details !== undefined && typeof item.details !== 'string') errors.push(`checks[${index}].details: 若提供必须是字符串（当前是${typeName(item.details)}）`);
      });
    }
  } else {
    errors.push(`phase: 未知阶段 ${String(phase)}`);
  }
  return { ok: errors.length === 0, errors };
}

// 执行者自检、监督器与提交协议共用同一继承规则，避免前面放行、最后才拒绝。
export function inheritanceProblem(declared, artifact) {
  if (!declared) return undefined;
  if (declared.mode !== undefined && declared.mode !== 'preserve' && declared.mode !== 'revise') return `继承产物模式无效：${artifact.path}`;
  if (declared.mode !== 'revise' && declared.sha256 !== artifact.sha256) return `继承产物的内容与核查记录不一致：${artifact.path}`;
  return undefined;
}

/**
 * Filesystem half of the contract: declared artifacts must be real, inside the
 * workspace, changed relative to this run's baseline, and never evidence files.
 * `git status` equality is never used: only content hashes prove a verification
 * run did not touch the code under verification.
 */
export function validateArtifacts(phase, business, options) {
  const { cwd, dir } = options;
  const errors = [];
  if (phase !== 'coder' || !Array.isArray(business.artifacts)) return { ok: true, errors, artifacts: [] };
  const baseline = readBaseline(options.baselineFile);
  // 续作继承：只有核查记录里同哈希声明的文件允许与本轮 baseline 相同。
  // 路径可能一边是 8.3 短名、一边是长路径；按系统最终路径对齐后再查声明与基线。
  const inherited = new Map((Array.isArray(options.inherited) ? options.inherited : [])
    .filter(item => item && typeof item.path === 'string')
    .map(item => [canonicalPath(item.path), item]));
  let baselineIndex;
  const baselineSha = path => {
    if (!baseline) return undefined;
    if (path in baseline) return baseline[path];
    baselineIndex ??= new Map(Object.entries(baseline).map(([key, value]) => [canonicalPath(key), value]));
    return baselineIndex.get(path);
  };
  const runRoot = canonicalPath(dirname(dir));
  const artifacts = [];
  business.artifacts.forEach((declared, index) => {
    if (!isNonEmptyString(declared)) return; // shape errors are reported by validateBusiness
    let resolved;
    try { resolved = artifact(declared, cwd); }
    catch (error) {
      errors.push(`artifacts[${index}] (${declared}): ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!relative(runRoot, resolved.path).startsWith('..')) {
      errors.push(`artifacts[${index}] (${declared}): 运行证据文件不能作为业务产物`);
      return;
    }
    const declaration = inherited.get(resolved.path);
    const problem = inheritanceProblem(declaration, resolved);
    if (problem) { errors.push(problem); return; }
    if (baseline && baselineSha(resolved.path) === resolved.sha256) {
      if (declaration?.sha256 === resolved.sha256) { artifacts.push(resolved); return; }
      errors.push(`artifacts[${index}] (${declared}): 与本轮 baseline.json 内容完全相同（本轮并未真正产出或修改该文件）`);
      return;
    }
    artifacts.push(resolved);
  });
  return { ok: errors.length === 0, errors, artifacts };
}

/** Reads this run's baseline hash map; a missing baseline is not an error on its own. */
export function readBaseline(path) {
  if (!path || !existsSync(path)) return undefined;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
}

/** One message shape for both the CLI and the supervisor, so they cannot drift. */
export function formatContractErrors(errors) {
  return errors.map(error => `- ${error}`).join('\n');
}
