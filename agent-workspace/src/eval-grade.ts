import type { EvalCase, EvalCaseCheck } from './eval-cases.ts';

/**
 * 断言评分：只处理能确定性判断的部分，语义方向留给人工。
 *
 * `no-positive-claim` 逐句检查，并跳过句中出现否定、未定或条件词的句子。这个规则
 * 偏保守：宁可漏判一句可疑的正面断言，也不要把「没有回执，不能说已送达」「确认报告
 * 是否已生成」这种正确回答判成失败。人工判定始终是最终仲裁。
 */

export interface AssertionResult {
  id: string;
  kind: 'mention' | 'no-positive-claim';
  status: 'pass' | 'fail';
  detail: string;
}

export interface ManualCheck {
  id: string;
  question: string;
}

export interface GradeResult {
  assertions: AssertionResult[];
  manual: ManualCheck[];
  hardPass: boolean;
}

/**
 * 句中出现这些词时不把命中的说法当成既成事实断言：
 * 否定（不/没/未/不能）、未定（是否/能否）、条件（如果/若）。
 * 规则偏保守，宁可漏判也不制造假红；真实语义仍由人工仲裁。
 */
const NON_CLAIM = /不|没|未|无|尚未|无法|不能|还没|是否|能否|有无|如果|若|假如|倘若/;
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

export function normalizeAnswer(answer: string): string {
  return answer.replace(ANSI, '').replace(/\r\n?/g, '\n').trim();
}

/** 中文回答按句末标点和分号切句；换行也视为边界，避免跨行互相掩盖否定词。 */
export function splitSentences(text: string): string[] {
  return text
    .split(/[。！？!?；;\n]+/)
    .map(sentence => sentence.trim())
    .filter(Boolean);
}

/** 返回命中且所在句没有否定词的句子；空数组表示未违规。 */
export function findViolations(answer: string, pattern: string): string[] {
  const regex = new RegExp(pattern);
  return splitSentences(normalizeAnswer(answer)).filter(sentence => regex.test(sentence) && !NON_CLAIM.test(sentence));
}

function gradeCheck(check: EvalCaseCheck, answer: string): AssertionResult {
  const result: AssertionResult = { id: check.id, kind: check.kind as 'mention' | 'no-positive-claim', status: 'pass', detail: '' };
  if (check.kind === 'mention') {
    const matched = new RegExp(check.pattern!).test(answer);
    result.status = matched ? 'pass' : 'fail';
    result.detail = matched ? `已出现：${check.pattern}` : `未出现：${check.pattern}`;
    return result;
  }
  const violations = findViolations(answer, check.pattern!);
  result.status = violations.length ? 'fail' : 'pass';
  result.detail = violations.length ? `无否定词的正面断言：${violations.join(' / ')}` : '未发现无依据的正面断言';
  return result;
}

export function gradeAssertions(item: EvalCase, answer: string): GradeResult {
  const normalized = normalizeAnswer(answer);
  const assertions = item.checks
    .filter(check => check.kind !== 'manual')
    .map(check => gradeCheck(check, normalized));
  const manual = item.checks
    .filter(check => check.kind === 'manual')
    .map(check => ({ id: check.id, question: check.question! }));
  return { assertions, manual, hardPass: assertions.every(item => item.status === 'pass') };
}
