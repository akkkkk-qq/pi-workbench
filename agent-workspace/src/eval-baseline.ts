/**
 * 行为评测回归基线：workbench 与 full-tasks 的“已观察到全绿”快照。
 *
 * 与固定决策题基线的边界：
 * - 固定题基线绑定案例内容哈希与人工判定，只能经 eval runner 的 finalize 流程写入；
 * - 行为基线只接受一次覆盖全套件、每题 status=pass 的协议结果，用于发现模型或提示词变化；
 * - 模型采样有随机性，基线不承诺每次都全绿，只把一次已验证的全绿作为比较起点；
 * - 基线只记录检查项 ID，不保存模型原文、工具参数或凭据。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EvalResult } from './eval-protocol.ts';

export type BehaviorSuite = 'workbench' | 'full-tasks';

export interface BehaviorBaseline {
  schemaVersion: 1;
  suite: BehaviorSuite;
  acceptedAt: string;
  /** 写入基线那次运行的最早开始时间，用于追溯来源。 */
  sourceRun: string;
  model: string | null;
  cases: Record<string, { status: 'pass'; checks: string[] }>;
}

export interface BehaviorBaselineDiff {
  path: string;
  baselineModel: string | null;
  currentModel: string | null;
  /** 基线为 pass、本次不再是 pass 的题；检查项缺失或未通过也计为回归。 */
  regressions: Array<{ caseId: string; reason: string }>;
  /** 本次出现、但基线尚未覆盖的题；只提示，不判失败。 */
  added: string[];
  /** 基线中仍有、但套件已不再包含的题；只提示，不判失败。 */
  removed: string[];
}

const BEHAVIOR_SUITES = new Set<BehaviorSuite>(['workbench', 'full-tasks']);

function invalid(path: string, message: string): never {
  throw new Error(`行为基线无效：${path} ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function baselineFilePath(root: string, suite: BehaviorSuite): string {
  if (!BEHAVIOR_SUITES.has(suite)) throw new Error(`不支持的行为套件：${suite}`);
  return join(root, 'baselines', `${suite}.json`);
}

/** 读取并校验基线；文件不存在返回 null，损坏则直接报错而不是静默跳过。 */
export function readBehaviorBaseline(root: string, suite: BehaviorSuite): BehaviorBaseline | null {
  const path = baselineFilePath(root, suite);
  if (!existsSync(path)) return null;
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, '')); }
  catch { invalid(path, '不是有效的 JSON'); }
  if (!isRecord(value)) invalid(path, '必须是对象');
  if (value.schemaVersion !== 1) invalid(path, 'schemaVersion 必须是 1');
  if (value.suite !== suite) invalid(path, `suite 必须是 ${suite}`);
  if (typeof value.acceptedAt !== 'string' || Number.isNaN(Date.parse(value.acceptedAt))) invalid(path, 'acceptedAt 必须是可解析的时间');
  if (typeof value.sourceRun !== 'string' || Number.isNaN(Date.parse(value.sourceRun))) invalid(path, 'sourceRun 必须是可解析的时间');
  if (value.model !== null && typeof value.model !== 'string') invalid(path, 'model 必须是字符串或 null');
  if (!isRecord(value.cases)) invalid(path, 'cases 必须是对象');
  const cases: BehaviorBaseline['cases'] = {};
  for (const [caseId, entry] of Object.entries(value.cases)) {
    if (!caseId.trim()) invalid(path, 'cases 含空题号');
    if (!isRecord(entry)) invalid(path, `cases.${caseId} 必须是对象`);
    if (entry.status !== 'pass') invalid(path, `cases.${caseId}.status 必须是 pass`);
    if (!Array.isArray(entry.checks) || !entry.checks.every(check => typeof check === 'string' && check.trim())) {
      invalid(path, `cases.${caseId}.checks 必须是非空字符串数组`);
    }
    cases[caseId] = { status: 'pass', checks: [...new Set(entry.checks as string[])] };
  }
  return {
    schemaVersion: 1,
    suite,
    acceptedAt: value.acceptedAt,
    sourceRun: value.sourceRun,
    model: value.model as string | null,
    cases,
  };
}

/** 结果里只能出现一个模型；不同模型混跑时不能写成一条基线。 */
function singleModel(results: EvalResult[]): { model: string | null; mixed: boolean } {
  const models = [...new Set(results.map(result => result.model))];
  return models.length === 1 ? { model: models[0], mixed: false } : { model: null, mixed: true };
}

/**
 * 从一次运行构造基线。任何缺题、重复、非 pass、待人工项或模型混跑都会返回问题列表，
 * 调用方只能在问题为空时写盘。
 */
export function buildBehaviorBaseline(input: {
  suite: BehaviorSuite;
  results: EvalResult[];
  expectedIds: string[];
  acceptedAt?: string;
}): { baseline: BehaviorBaseline | null; problems: string[] } {
  const { suite, results, expectedIds } = input;
  if (!BEHAVIOR_SUITES.has(suite)) return { baseline: null, problems: [`${suite} 不是行为套件`] };
  const problems: string[] = [];
  const expected = [...new Set(expectedIds)];
  const byId = new Map<string, EvalResult>();
  for (const result of results) {
    if (result.suite !== suite) problems.push(`${result.caseId} 属于 ${result.suite}，不是 ${suite}`);
    if (byId.has(result.caseId)) problems.push(`${result.caseId} 有重复结果`);
    byId.set(result.caseId, result);
  }
  const expectedSet = new Set(expected);
  const missing = expected.filter(caseId => !byId.has(caseId));
  if (missing.length) problems.push(`缺少题目：${missing.join('、')}`);
  const extra = [...byId.keys()].filter(caseId => !expectedSet.has(caseId));
  if (extra.length) problems.push(`包含套件外的题目：${extra.join('、')}`);
  if (!results.length) problems.push('没有可写入的结果');
  for (const result of results) {
    if (result.status !== 'pass') {
      problems.push(`${result.caseId} 状态为 ${result.status}${result.error ? `（${result.error}）` : ''}，只有全部 pass 才能写基线`);
    }
    if (result.manual.length) problems.push(`${result.caseId} 仍有 ${result.manual.length} 个待人工项`);
  }
  const { model, mixed } = singleModel(results);
  if (mixed) problems.push('本次结果的模型不一致，无法写入单一基线');
  if (problems.length) return { baseline: null, problems };
  return {
    baseline: {
      schemaVersion: 1,
      suite,
      acceptedAt: input.acceptedAt ?? new Date().toISOString(),
      sourceRun: results.map(result => result.startedAt).sort()[0],
      model,
      cases: Object.fromEntries(expected.map(caseId => {
        const result = byId.get(caseId)!;
        return [caseId, { status: 'pass' as const, checks: [...new Set(result.checks.filter(check => check.passed).map(check => check.id))] }];
      })),
    },
    problems: [],
  };
}

export function writeBehaviorBaseline(root: string, baseline: BehaviorBaseline): string {
  const path = baselineFilePath(root, baseline.suite);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(baseline, null, 2)}\n`);
  renameSync(temp, path);
  return path;
}

/**
 * 只比较本次实际选中的题；未选中的基线题不报告为 removed。
 * `suiteIds` 用于区分“套件里已删除的题”和“本次没跑但套件仍有的题”。
 */
export function diffBehaviorBaseline(input: {
  path: string;
  baseline: BehaviorBaseline;
  results: EvalResult[];
  suiteIds: string[];
  selection: string[];
}): BehaviorBaselineDiff {
  const { path, baseline, results } = input;
  const suite = new Set(input.suiteIds);
  const selected = new Set(input.selection);
  const current = new Map(results.map(result => [result.caseId, result]));
  const diff: BehaviorBaselineDiff = {
    path,
    baselineModel: baseline.model,
    currentModel: singleModel(results).model,
    regressions: [],
    added: [],
    removed: [],
  };
  for (const [caseId, accepted] of Object.entries(baseline.cases)) {
    if (!suite.has(caseId)) { diff.removed.push(caseId); continue; }
    if (!selected.has(caseId)) continue;
    const now = current.get(caseId);
    if (!now) { diff.regressions.push({ caseId, reason: '本次没有产生结果' }); continue; }
    if (now.status !== 'pass') {
      diff.regressions.push({ caseId, reason: `期望 pass，实际 ${now.status}${now.error ? `：${now.error}` : ''}` });
      continue;
    }
    const passed = new Set(now.checks.filter(check => check.passed).map(check => check.id));
    const missing = accepted.checks.filter(checkId => !passed.has(checkId));
    if (missing.length) diff.regressions.push({ caseId, reason: `检查项未通过或缺失：${missing.join('、')}` });
  }
  for (const result of results) if (selected.has(result.caseId) && !(result.caseId in baseline.cases)) diff.added.push(result.caseId);
  return diff;
}

export function formatBehaviorBaselineDiff(input: { suite: BehaviorSuite; diff: BehaviorBaselineDiff }): string[] {
  const { suite, diff } = input;
  const label = `${suite} 基线（${diff.path}）`;
  const lines: string[] = [];
  if (!diff.regressions.length) lines.push(`${label}：无回归`);
  else {
    lines.push(`${label}：回归 ${diff.regressions.length} 题`);
    for (const item of diff.regressions) lines.push(`  - ${item.caseId}：${item.reason}`);
  }
  if (diff.added.length) lines.push(`  未入基线的新题：${diff.added.join('、')}（重跑并 --write-baseline 才能纳入）`);
  if (diff.removed.length) lines.push(`  基线中已不在套件的题：${diff.removed.join('、')}`);
  if (diff.baselineModel && diff.currentModel && diff.baselineModel !== diff.currentModel) {
    lines.push(`  注意：基线模型 ${diff.baselineModel} 与本次 ${diff.currentModel} 不同，差异不能直接归因于代码或提示词改动`);
  }
  return lines;
}
