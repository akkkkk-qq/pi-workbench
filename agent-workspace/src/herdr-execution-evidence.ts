import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readResult, resultFileHash, resultHash, verifyArtifacts } from './delegation.ts';
import { artifact, hash } from './run-files.mjs';

export interface HerdrExecutionEvidence {
  kind: 'herdr-result'; goalId: string; runId: string; delegationId: string;
  paneId: string; resultPath: string; resultVersion: number; resultHash: string;
  baselinePath:string;baselineHash:string;driftPath:string;driftHash:string;
}

/** A persistent Agent publishes a result; this never claims that its OS process exited. */
export function readHerdrExecution(db: DatabaseSync, path: string, goalId: string, runId: string) {
  const proof = JSON.parse(readFileSync(path, 'utf8')) as HerdrExecutionEvidence;
  const row = db.prepare('SELECT * FROM delegations WHERE id=?').get(proof.delegationId);
  const binding=db.prepare('SELECT workspace,baseline_hash,delegation_id FROM herdr_goal_bindings WHERE goal_id=?').get(goalId);
  if (proof.kind !== 'herdr-result' || proof.goalId !== goalId || proof.runId !== runId || !row ||
    row.goal_id !== goalId || row.run_id !== runId || row.pane_id !== proof.paneId ||
    row.submit_state === 'rejected' || !binding || binding.delegation_id!==proof.delegationId ||
    binding.baseline_hash!==proof.baselineHash || resolve(String(row.result_path)) !== resolve(proof.resultPath)) {
    throw Error('Herdr result is not bound to this registered goal/run/pane');
  }
  if (hash(readFileSync(proof.baselinePath))!==proof.baselineHash || hash(readFileSync(proof.driftPath))!==proof.driftHash) throw Error('Herdr baseline or drift evidence changed');
  const before=JSON.parse(readFileSync(proof.baselinePath,'utf8'));
  if (before.goalId!==goalId || before.runId!==runId || before.workspace!==binding.workspace) throw Error('Herdr baseline identity mismatch');
  const result = readResult(proof.resultPath);
  if (result.delegationId !== proof.delegationId || result.runId !== runId || result.resultVersion !== proof.resultVersion ||
    resultHash(result) !== proof.resultHash || resultFileHash(proof.resultPath) !== proof.resultHash ||
    !Number.isFinite(Date.parse(result.publishedAt)) || Date.parse(result.publishedAt) < Number(row.created_at) - 1000 ||
    !['completed','no-change-required','negative-finding'].includes(result.outcome) || !result.artifacts.length ||
    verifyArtifacts([...result.artifacts,...result.sources]).length) throw Error('Herdr result missing, stale or changed');
  if (result.artifacts.some(a => !a.size || statSync(a.path).mtimeMs < Number(row.created_at) - 1000)) {
    throw Error('Herdr result requires fresh nonempty artifacts; old sources are references only');
  }
  for (const ref of result.artifacts) {
    const current=artifact(ref.path,String(binding.workspace));
    if (before.files[current.path]===current.sha256) throw Error('Herdr result requires fresh changed artifacts');
  }
  return result;
}
