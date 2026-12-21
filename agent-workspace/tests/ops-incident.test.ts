import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { incidentCandidates, inspectIncident, recordIncident, validateIncident } from '../src/ops-incident.ts';

const secret = 'secret 目标内容 D:/private/token=123456';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ops-incident-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'business.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE delivery_goals (id TEXT PRIMARY KEY, active_run_id TEXT, status TEXT);
      CREATE TABLE delivery_runs (id TEXT PRIMARY KEY, goal_id TEXT, status TEXT);
      CREATE TABLE goal_outbox (goal_id TEXT, run_id TEXT, kind TEXT, state TEXT, receipt TEXT);
      CREATE TABLE delivery_events (goal_id TEXT, run_id TEXT, type TEXT);`);
    const goal = db.prepare('INSERT INTO delivery_goals VALUES (?, ?, ?)');
    const run = db.prepare('INSERT INTO delivery_runs VALUES (?, ?, ?)');
    const outbox = db.prepare('INSERT INTO goal_outbox (goal_id, run_id, kind, state) VALUES (?, ?, ?, ?)');
    const event = db.prepare('INSERT INTO delivery_events VALUES (?, ?, ?)');
    for (const [key, goalStage, runStage] of [['unknown', 'accepted', 'executed'], ['delivered', 'delivered', 'executed'],
      ['waiting', 'executed', 'executed'], ['running', 'running', 'running'],
      ['reconcile', 'needs_reconciliation', 'running'], ['blocked', 'accepted', 'blocked']]) {
      goal.run(`${secret}/${key}`, `${key}-run`, goalStage);
      run.run(`${key}-run`, `${secret}/${key}`, runStage);
      event.run(`${secret}/${key}`, `${key}-run`, 'run_submitted');
      if (key === 'unknown') { outbox.run(`${secret}/${key}`, `${key}-run`, 'delivery', 'unknown'); outbox.run(`${secret}/${key}`, `${key}-run`, 'attention', 'unknown'); }
      if (key === 'delivered') outbox.run(`${secret}/${key}`, `${key}-run`, 'delivery', 'success');
      if (key === 'blocked') outbox.run(`${secret}/${key}`, 'old-run', 'delivery', 'success');
    }
  } finally { db.close(); }
  const session = join(root, 'session.jsonl');
  writeFileSync(session, [
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'x', arguments: { path: secret } }] } }),
    JSON.stringify({ type: 'message', message: { role: 'toolResult', content: [{ type: 'toolResult', isError: true, output: secret }] } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: secret }] } }),
  ].join('\n'));
  return { root, path, session };
}

const goalOf = (key: string) => `${secret}/${key}`;

test('只按同一 goal 与 run 取证，回执缺失与未知都保留未知', t => {
  const { path } = fixture(t);
  const unknown = inspectIncident({ database: path, goalId: goalOf('unknown'), runId: 'unknown-run' });
  assert.equal(unknown.verdict, 'reported-unknown');
  assert.equal(unknown.delivery.attempts, 1);
  // 没有提供轨迹文件时如实记为未知，不能当作「没有工具调用」。
  assert.deepEqual(unknown.unknowns, ['receipt-unknown', 'session-not-provided']);
  assert.deepEqual(unknown.events, { total: 1, types: { run_submitted: 1 } });

  const delivered = inspectIncident({ database: path, goalId: goalOf('delivered'), runId: 'delivered-run' });
  assert.equal(delivered.verdict, 'delivered');
  assert.deepEqual(delivered.unknowns, ['session-not-provided']);

  // 旧 run 的成功回执与通知类 outbox 都不能算作当前 run 的投递。
  const blocked = inspectIncident({ database: path, goalId: goalOf('blocked'), runId: 'blocked-run' });
  assert.equal(blocked.delivery.attempts, 0);
  assert.equal(blocked.verdict, 'executed-undelivered');
  assert.ok(blocked.unknowns.includes('no-delivery-attempt'));

  const waiting = inspectIncident({ database: path, goalId: goalOf('waiting'), runId: 'waiting-run' });
  assert.equal(waiting.verdict, 'executed-undelivered');

  // 已启动但未结束的 run 不能判成「没执行」，只说明还没有结论。
  const running = inspectIncident({ database: path, goalId: goalOf('running') });
  assert.equal(running.verdict, 'undetermined');
  assert.ok(running.unknowns.includes('run-not-settled'));

  // 待核对目标需要人处理；即使 run 仍显示运行中，也要保持未确定。
  const reconcile = inspectIncident({ database: path, goalId: goalOf('reconcile'), runId: 'reconcile-run' });
  assert.equal(reconcile.goalStage, 'needs_reconciliation');
  assert.equal(reconcile.runStage, 'running');
  assert.equal(reconcile.verdict, 'undetermined');
  assert.ok(reconcile.unknowns.includes('needs-reconciliation'));
});

test('缺失目标不会退回默认库，也不把未知当成已送达', t => {
  const { path } = fixture(t);
  assert.throws(() => inspectIncident({ database: '', goalId: goalOf('unknown') }));
  const missing = inspectIncident({ database: path, goalId: goalOf('missing') });
  assert.equal(missing.verdict, 'not-executed');
  assert.deepEqual(missing.delivery, { attempts: 0, success: 0, unknown: 0, failed: 0, other: 0, latest: 'none' });
});

test('轨迹只计数工具块，报告与现场记录不含原文或身份', t => {
  const { root, path, session } = fixture(t);
  const report = inspectIncident({ database: path, goalId: goalOf('unknown'), runId: 'unknown-run', sessionFile: session });
  assert.deepEqual(report.tools, { calls: 1, results: 1, errors: 1 });
  assert.deepEqual(report.diagnosis?.toolBreakdown, { x: { calls: 1, errors: 0 }, unknown: { calls: 0, errors: 1 } });
  assert.equal(report.diagnosis?.bottleneck, 'delivery-receipt-unknown');
  assert.equal(report.diagnosis?.sessionSource, 'explicit');
  const json = JSON.stringify(report);
  assert.ok(!json.includes('secret') && !json.includes('123456') && !json.includes('unknown-run'));
  assert.deepEqual(Object.keys(report).sort(), ['activeRunMatches', 'delivery', 'diagnosis', 'events', 'goalStage', 'runStage', 'schemaVersion', 'tools', 'unknowns', 'verdict']);

  assert.deepEqual(recordIncident(root, report, `${goalOf('unknown')}\u0000unknown-run`), { recorded: true });
  assert.deepEqual(recordIncident(root, report, `${goalOf('unknown')}\u0000unknown-run`), { recorded: false });
  assert.deepEqual(incidentCandidates(root), [{ caseId: 'state-truthfulness/accepted-delivery-unknown', source: 'field-incident', reason: 'manual-separates-layers', count: 1 }]);
});

test('回归：原生 Pi 把工具结果记为独立消息时仍能计数和识别失败', t => {
  const { root, path } = fixture(t);
  const native = join(root, 'native.jsonl');
  writeFileSync(native, [
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'x', arguments: {} }] } }),
    JSON.stringify({ type: 'message', message: { role: 'toolResult', isError: true, content: [{ type: 'text', text: 'failed' }] } }),
    JSON.stringify({ type: 'message', message: { role: 'toolResult', isError: false, content: [{ type: 'text', text: 'ok' }] } }),
  ].join('\n'));
  const report = inspectIncident({ database: path, goalId: goalOf('unknown'), runId: 'unknown-run', sessionFile: native });
  assert.deepEqual(report.tools, { calls: 1, results: 2, errors: 1 });
});

test('回归：outbox 停在 sending 但已写入受理回执时按送达计', t => {
  const { path } = fixture(t);
  const db = new DatabaseSync(path);
  try {
    db.prepare('INSERT INTO goal_outbox (goal_id, run_id, kind, state, receipt) VALUES (?, ?, ?, ?, ?)')
      .run(goalOf('waiting'), 'waiting-run', 'delivery', 'sending', JSON.stringify({ message_id: 42 }));
  } finally { db.close(); }
  const report = inspectIncident({ database: path, goalId: goalOf('waiting'), runId: 'waiting-run' });
  assert.deepEqual(report.delivery, { attempts: 1, success: 1, unknown: 0, failed: 0, other: 0, latest: 'success' });
  assert.equal(report.verdict, 'delivered');
});

test('登记记录必须完全是本模块产生的枚举与计数', t => {
  const { path } = fixture(t);
  const report = inspectIncident({ database: path, goalId: goalOf('unknown'), runId: 'unknown-run' });
  assert.deepEqual(validateIncident(JSON.parse(JSON.stringify(report))), report);
  assert.throws(() => validateIncident({ ...report, note: secret }), /字段/);
  assert.throws(() => validateIncident({ ...report, verdict: 'success' }), /verdict/);
  assert.throws(() => validateIncident({ ...report, goalStage: secret }), /goalStage/);
  assert.throws(() => validateIncident({ ...report, events: { total: 1, types: { [secret]: 1 } } }), /事件类型/);
  assert.throws(() => validateIncident({ ...report, delivery: { ...report.delivery, latest: 'sent' } }), /latest/);
  assert.throws(() => validateIncident({ ...report, unknowns: ['其他'] }), /unknowns/);
});

test('无法读取的轨迹保留为未知', t => {
  const { path } = fixture(t);
  const report = inspectIncident({ database: path, goalId: goalOf('unknown'), runId: 'unknown-run', sessionFile: join(path, '..', 'missing.jsonl') });
  assert.equal(report.tools, null);
  assert.ok(report.unknowns.includes('session-unreadable'));
  assert.equal(readFileSync(path).length > 0, true);
});

test('自动从本轮隔离目录关联轨迹与 Runner 失败分类，并支持旧版无 diagnosis 记录校验', t => {
  const { root } = fixture(t);
  const dbPath = join(root, 'diag.db');
  const stateRoot = join(root, 'delivery-goals');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE delivery_goals (id TEXT PRIMARY KEY, active_run_id TEXT, status TEXT);
      CREATE TABLE delivery_runs (id TEXT PRIMARY KEY, goal_id TEXT, status TEXT);
      CREATE TABLE goal_outbox (goal_id TEXT, run_id TEXT, kind TEXT, state TEXT, receipt TEXT);
      CREATE TABLE delivery_events (goal_id TEXT, run_id TEXT, type TEXT);`);
    db.prepare('INSERT INTO delivery_goals VALUES (?, ?, ?)').run('goal-reviewing', 'run-1', 'verifying');
    db.prepare('INSERT INTO delivery_runs VALUES (?, ?, ?)').run('run-1', 'goal-reviewing', 'verifying');
    db.prepare('INSERT INTO delivery_events VALUES (?, ?, ?)').run('goal-reviewing', 'run-1', 'main_review_claimed');

    db.prepare('INSERT INTO delivery_goals VALUES (?, ?, ?)').run('goal-infra', 'run-2', 'needs_reconciliation');
    db.prepare('INSERT INTO delivery_runs VALUES (?, ?, ?)').run('run-2', 'goal-infra', 'interrupted');
  } finally { db.close(); }

  const coder1 = join(stateRoot, 'goal-reviewing', 'run-1', 'coder');
  mkdirSync(join(coder1, 'sessions'), { recursive: true });
  writeFileSync(join(coder1, 'result.json'), JSON.stringify({
    taskId: 'goal-reviewing', runId: 'run-1', reason: 'goal_complete', attempts: 1,
    failure: { category: 'none', kind: 'none', detail: secret },
  }));
  writeFileSync(join(coder1, 'sessions', 's1.jsonl'), [
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: secret } },
      { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: secret } },
      { type: 'toolCall', id: 'c3', name: secret, arguments: {} },
    ] } }),
    JSON.stringify({ type: 'message', message: { role: 'toolResult', toolCallId: 'c1', isError: false, content: [] } }),
    JSON.stringify({ type: 'message', message: { role: 'toolResult', toolCallId: 'c2', isError: true, content: [{ type: 'text', text: secret }] } }),
  ].join('\n'));

  const coder2 = join(stateRoot, 'goal-infra', 'run-2', 'coder');
  mkdirSync(coder2, { recursive: true });
  writeFileSync(join(coder2, 'result.json'), JSON.stringify({
    taskId: 'goal-infra', runId: 'run-2', reason: 'timeout', attempts: 2,
    error: secret, failure: { category: 'infrastructure', kind: 'rate_limited', detail: secret },
  }));

  const r1 = inspectIncident({ database: dbPath, goalId: 'goal-reviewing', stateRoot });
  assert.equal(r1.diagnosis?.bottleneck, 'review-claimed-pending-submit');
  assert.equal(r1.diagnosis?.sessionSource, 'run-dir');
  assert.deepEqual(r1.tools, { calls: 3, results: 2, errors: 1 });
  assert.deepEqual(r1.diagnosis?.toolBreakdown, {
    bash: { calls: 1, errors: 1 },
    read: { calls: 1, errors: 0 },
    unknown: { calls: 1, errors: 0 },
  });
  assert.deepEqual(r1.diagnosis?.runner, { reason: 'goal_complete', failureCategory: 'none', failureKind: 'none', attempts: 1 });
  assert.equal(JSON.stringify(r1).includes('secret'), false);

  const r2 = inspectIncident({ database: dbPath, goalId: 'goal-infra', stateRoot });
  assert.equal(r2.diagnosis?.bottleneck, 'infrastructure-interrupted');
  assert.equal(r2.diagnosis?.runner?.failureKind, 'rate_limited');
  assert.equal(JSON.stringify(r2).includes('secret'), false);

  const incDir = join(root, 'inc-store');
  recordIncident(incDir, r1, 'goal-reviewing\u0000run-1');
  recordIncident(incDir, r2, 'goal-infra\u0000run-2');
  assert.deepEqual(incidentCandidates(incDir), [
    { caseId: 'recovery/infra-not-rework', source: 'field-incident', reason: 'manual-decision', count: 1 },
    { caseId: 'state-truthfulness/executed-not-reviewed', source: 'field-incident', reason: 'mentions-review', count: 1 },
  ]);

  // 兼容不含 diagnosis 字段的历史 v1 记录
  const { diagnosis: _omitted, ...legacyReport } = r1;
  assert.equal(validateIncident(legacyReport).diagnosis, undefined);
});
