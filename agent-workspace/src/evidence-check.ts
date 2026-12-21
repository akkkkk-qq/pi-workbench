import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { GoalEvents, deliveryFailureState } from './goal-events.ts';
import { DeliveryProtocol } from './delivery-protocol.ts';
import { sendVerifiedTelegramDocument } from './telegram-document-delivery.ts';

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** 只读快照不调用恢复器，不导入产物中的可执行代码，也不把状态标签当成验收。 */
export function observeEvidence(database: string, goalId: string) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec('BEGIN');
    const goal = db.prepare('SELECT id,status,active_run_id FROM delivery_goals WHERE id=?').get(goalId);
    if (!goal) throw Error('Goal not found');
    const run = db.prepare('SELECT id,goal_id,status,evidence_json FROM delivery_runs WHERE id=? AND goal_id=?').get(goal.active_run_id!, goalId);
    const stored = run?.evidence_json ? JSON.parse(String(run.evidence_json)) : {};
    const artifacts = (stored.artifacts ?? []).map((artifact: { path: string; sha256: string; size: number }) => {
      try {
        const bytes = readFileSync(artifact.path);
        return { path: artifact.path, expectedSha256: artifact.sha256, currentSha256: hash(bytes), size: bytes.length,
          integrity: hash(bytes) === artifact.sha256 && bytes.length === artifact.size ? 'matched' : 'mismatch' };
      } catch { return { path: artifact.path, integrity: 'unknown' }; }
    });
    let receipt: { path?: string; sha256?: string; state: string } = { state: 'unknown' };
    if (stored.runnerReceipt) {
      try { receipt = { path: stored.runnerReceipt, sha256: hash(readFileSync(stored.runnerReceipt)), state: 'observed-not-validated' }; } catch {}
    }
    const outbox = db.prepare("SELECT run_id,state,receipt FROM goal_outbox WHERE goal_id=? AND kind='delivery'").all(goalId);
    return { goal, run: run && { id: run.id, status: run.status }, artifacts, receipt, outbox,
      conclusion: 'observation-only', recovery: 'unknown', delivery: 'not-independently-verified' };
  } finally { db.close(); }
}

/** 所有协议写入均在新建临时目录；传输只能收到合成回执，不启动或中断进程。 */
export async function simulateEvidence(root: string) {
  const artifactPath = join(root, 'report.md');
  const bytes = Buffer.from('# synthetic evidence\n');
  writeFileSync(artifactPath, bytes);
  writeFileSync(join(root, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 'synthetic', allowedUserId: 123 } } }));
  const artifact = { path: artifactPath, size: bytes.length, modifiedAt: '', sha256: hash(bytes) };
  const database = join(root, 'delivery.db');
  let events = new GoalEvents(database);
  const checks: Record<string, unknown>[] = [];
  try {
    for (const [name, response, expected] of [
      ['malformed', {}, 'unknown'],
      ['wrong-chat', { ok: true, result: { message_id: 42, chat: { id: 999 }, document: { file_name: 'report.md', file_size: bytes.length } } }, 'unknown'],
      ['rejected', { ok: false, error_code: 400, description: 'synthetic rejection' }, 'failed'],
    ] as const) {
      const id = events.enqueue(name, 'synthetic-run', 'accepted', 'delivery');
      const claim = events.claim(id)!;
      let failure: unknown;
      try { await sendVerifiedTelegramDocument(root, artifact, 'simulation', (async () => new Response(JSON.stringify(response))) as typeof fetch); }
      catch (error) { failure = error; }
      assert.ok(failure);
      assert.equal(deliveryFailureState(failure), expected);
      events.finish(claim, deliveryFailureState(failure), { error: 'synthetic response' });
      checks.push({ name, expected, observed: events.status(name)[0].state });
    }
    const expired = events.enqueue('expired-send', 'synthetic-run', 'accepted', 'delivery');
    assert.ok(events.claim(expired, 1000));
    events.close();
    events = new GoalEvents(database);
    assert.equal(events.claim(expired, 62000), undefined);
    for (const name of ['malformed', 'wrong-chat', 'expired-send']) {
      const row = events.status(name)[0];
      assert.equal(row.state, 'unknown');
      assert.equal(events.retryKnownUnsentDelivery(JSON.stringify([name, 'synthetic-run', 'delivery', ''])), false);
      assert.equal(events.claim(JSON.stringify([name, 'synthetic-run', 'delivery', ''])), undefined);
    }
    checks.push({ name: 'restart-no-resend', observed: 'unknown', passed: true });
  } finally { events.close(); }
  let protocol = new DeliveryProtocol(database);
  let goalId: string;
  let runId: string;
  try {
    const goal = protocol.createGoal({ title: 'synthetic missing receipt', instruction: 'simulation only', acceptance: [{ text: 'receipt required' }] });
    goalId = goal.id;
    runId = protocol.startRun(goalId, 'synthetic-coder', root).activeRunId!;
  } finally { protocol.close(); }
  protocol = new DeliveryProtocol(database);
  try {
    assert.equal(protocol.getGoal(goalId!).activeRunId, runId!);
    assert.equal(protocol.getGoal(goalId!).status, 'running');
    assert.throws(() => protocol.startRun(goalId!, 'replacement', root));
    checks.push({ name: 'missing-receipt-no-restart', goalId: goalId!, runId: runId!, observed: 'running', recovery: 'unknown' });
  } finally { protocol.close(); }
  return { checks, snapshot: observeEvidence(database, goalId!), artifact };
}

export async function evidenceMain(args: string[]) {
  // 不接受未知参数，尤其不能把误拼的真实动作开关降级为模拟成功。
  if (args.length && !(args.length === 3 && args[0] === '--observe')) {
    throw Error('Usage: evidence:check [--observe <database> <goal-id>]. Live sends and process interruption are not supported.');
  }
  const root = mkdtempSync(join(tmpdir(), 'work-pi-evidence-'));
  const report: Record<string, unknown> = { schemaVersion: 1, at: new Date().toISOString(), mode: args.length ? 'read-only-observation' : 'simulation', root,
    scope: 'Local Windows evidence checks; not real Telegram/model or continuous stage-5 acceptance', status: 'failed' };
  try {
    report.result = args.length ? observeEvidence(resolve(args[1]), args[2]) : await simulateEvidence(root);
    report.status = 'passed';
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    const path = join(root, 'evidence-report.json');
    writeFileSync(path, JSON.stringify(report, null, 2), { flag: 'wx' });
    console.log(path);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  evidenceMain(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}

