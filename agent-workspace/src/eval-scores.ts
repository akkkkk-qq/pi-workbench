import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVAL_PROTOCOL_VERSION, type EvalResult } from './eval-protocol.ts';

// 看板只需要评测状态，不持久化模型回答、提示词或错误原文。
export function writeEvalScores(results: readonly EvalResult[], root = fileURLToPath(new URL('../eval/workbench-runs/', import.meta.url))): void {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'scores-'));
  const scores = results.map(({ suite, caseId, status, startedAt }) => ({ suite, caseId, status, startedAt }));
  writeFileSync(join(dir, 'scores.json'), JSON.stringify({ protocolVersion: EVAL_PROTOCOL_VERSION, results: scores }, null, 2) + '\n');
}
