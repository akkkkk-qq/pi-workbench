import { join } from 'node:path';
import { loadEvalCases, type EvalCase } from './eval-cases.ts';

/** root 指向工作台 eval 目录；实验题使用独立的案例和提示词快照。 */
export function loadLabCases(root: string): EvalCase[] {
  return loadEvalCases({ root: join(root, 'labs') });
}
