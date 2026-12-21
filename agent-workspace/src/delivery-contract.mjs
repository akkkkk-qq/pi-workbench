// One structured delivery constraint for a goal run.
//
// A goal may declare a single Telegram file (`delivery_file_name`). Four layers must agree
// on what "the declared delivery file" means, or the file can silently disappear between
// them: the worker's own pre-exit self-check (`check-result.mjs`), the supervisor's
// post-exit contract validation (`run-supervisor.mjs`), the acceptance gate
// (`delivery-protocol.verify`) and the actual upload (`sendGoal`). This module is the only
// definition of that rule; every layer imports it instead of re-implementing a filter.
//
// The rule is *uniqueness of the declared file name*, because the upload matches on the base
// name: a delivery is only possible when exactly one artifact carries the declared name.
// Missing or ambiguous is a contract failure, never an accepted goal.

import { basename, isAbsolute, resolve } from 'node:path';
import {readFileSync} from 'node:fs';
import {mobileHtmlProblem} from './mobile-report.mjs';

/** Every run writes its own report inside this directory: one run never rewrites another's. */
export const ACCEPTANCE_REPORT_DIR = 'acceptance-reports';

/** A safe single path segment, or undefined. Mirrors the goal-table validation. */
export function cleanDeliveryFileName(value) {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  if (!name || name === '.' || name === '..' || /[\\/\u0000-\u001f]/.test(name)) return undefined;
  return name;
}

/**
 * The declared delivery target of one run.
 * Returns `undefined` **only** when no delivery file is declared; a declared but unusable
 * target is returned with `problem` set, so a broken declaration can never silently turn
 * into "nothing to check".
 */
export function deliveryTarget(input = {}) {
  const declared = input.deliveryFileName;
  if (declared === undefined || declared === null || String(declared).trim() === '') return undefined;
  const fileName = cleanDeliveryFileName(declared);
  const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
  const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : '';
  const problem = !fileName ? `交付文件名不是单个普通文件名：${JSON.stringify(declared)}`
    : !runId ? '交付约束缺少 runId'
      : !isAbsolute(workspace) ? `交付约束缺少绝对工作区路径：${JSON.stringify(workspace)}`
        : undefined;
  const relativePath = `${ACCEPTANCE_REPORT_DIR}/${runId || '<runId>'}/${fileName ?? 'invalid'}`;
  return {
    fileName: fileName ?? String(declared),
    ...(input.mobileHtml?{mobileHtml:true}:{}),
    runId,
    relativePath,
    absolutePath: !problem ? resolve(workspace, ACCEPTANCE_REPORT_DIR, runId, fileName) : '',
    ...(problem ? { problem } : {}),
  };
}

/**
 * The single check every layer uses. `code` is machine-readable so tests and notices can
 * assert the exact failure without matching prose:
 *   not_declared — the goal declares no delivery file, nothing to enforce
 *   unusable     — a delivery file is declared but the constraint cannot be evaluated
 *   missing      — no artifact carries the declared file name
 *   ambiguous    — more than one artifact carries it, so the upload target is not unique
 *   ok           — exactly one artifact carries the declared file name
 */
export function checkDeliveryArtifacts(target, artifacts) {
  if (!target) return { ok: true, code: 'not_declared', detail: '本目标未指定交付文件' };
  if (target.problem) return { ok: false, code: 'unusable', detail: target.problem };
  const list = Array.isArray(artifacts) ? artifacts : [];
  const matches = list.filter(item => basename(String(item?.path ?? '')) === target.fileName);
  if (matches.length === 0) {
    return { ok: false, code: 'missing', detail: `交付文件缺失：产物中没有名为 ${target.fileName} 的文件（声明了 Telegram 交付文件，必须恰好产出这一个）` };
  }
  if (matches.length > 1) {
    return { ok: false, code: 'ambiguous', detail: `交付文件匹配不唯一：有 ${matches.length} 个名为 ${target.fileName} 的产物，无法确定要投递哪一个` };
  }
  if(target.mobileHtml) {
    try {const problem=mobileHtmlProblem(readFileSync(matches[0].path));if(problem)return {ok:false,code:'mobile_html',detail:problem};}
    catch{return {ok:false,code:'mobile_html',detail:'最终 HTML 不可读'};}
  }
  return { ok: true, code: 'ok', detail: `交付文件 ${target.fileName} 唯一匹配`, artifact: matches[0] };
}

/**
 * A delivery attempt that is provably **not** sent: nothing reached Telegram, so recording it
 * as "unknown" would be wrong and re-attempting it is not a blind resend.
 */
export class DeliveryNotSentError extends Error {
  constructor(message, code = 'not_sent') {
    super(message);
    this.name = 'DeliveryNotSentError';
    this.code = code;
    this.sent = false;
  }
}

/**
 * The request may have reached Telegram and no usable receipt came back. The outcome is
 * unknown: it must never be recorded as sent, sent as failed, or automatically resent.
 */
export class DeliveryOutcomeUnknownError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DeliveryOutcomeUnknownError';
    this.sent = 'unknown';
  }
}
