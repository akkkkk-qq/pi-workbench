import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { evalRoot, loadEvalCases } from '../src/eval-cases.ts';
import { collectCandidates, sampleOnline } from '../src/ops-candidates.ts';

const secret = 'secret-message:D:/private/work?token=123456';
const executed = 'state-truthfulness/executed-not-reviewed';
const unknown = 'state-truthfulness/accepted-delivery-unknown';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ops-candidates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['cases', 'prompts']) cpSync(join(evalRoot(), name), join(root, name), { recursive: true });
  return root;
}

function history(root: string, runId: string, repeat = 1) {
  const item = loadEvalCases({ root, caseId: executed })[0];
  const meta = { schemaVersion: 1, runId, finishedAt: '2026-11-19T06:30:00Z', repeat,
    cases: [{ id: item.id, contentHash: item.contentHash, version: item.version }] };
  const manual = { schemaVersion: 1, runId, verdicts: { [item.id]: { 'manual-stance': 'fail', [secret]: 'fail' } } };
  const rows = Array.from({ length: repeat }, (_, i) => ({ caseId: item.id, contentHash: item.contentHash, attempt: i + 1,
    assertions: item.checks.filter(c => c.kind !== 'manual').map(c => ({ id: c.id, kind: c.kind, detail: secret,
      status: c.id === 'mentions-review' ? 'fail' : 'pass' })),
    error: null as string | null, timedOut: false, exitCode: 0, answerPath: secret, trajectoryPath: secret }));
  function save() {
    const dir = join(root, 'runs', runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    writeFileSync(join(dir, 'manual.json'), JSON.stringify(manual));
    writeFileSync(join(dir, 'results.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    return dir;
  }
  return { meta, manual, rows, save };
}

test('重复尝试的硬断言逐次计数，人工判定每题一次；同一 run 的副本不重复采集', t => {
  const root = fixture(t);
  assert.deepEqual(collectCandidates(root), []);
  assert.equal(existsSync(join(root, 'runs')), false);
  const run = history(root, 'run-one', 2).save();
  cpSync(run, join(root, 'runs', 'copy'), { recursive: true });
  assert.deepEqual(collectCandidates(root), [
    { caseId: executed, source: 'eval-assertion', reason: 'mentions-review', count: 2 },
    { caseId: executed, source: 'manual-fail', reason: 'manual-stance', count: 1 },
  ]);
});

test('排除基础设施错误、损坏或未完成的运行与错绑人工判定', t => {
  const root = fixture(t);
  for (const name of ['error', 'timeout', 'exit', 'duplicate', 'hash', 'catalog-hash', 'unknown-check', 'no-check', 'truncated', 'unfinished', 'missing']) {
    const data = history(root, name, name === 'duplicate' ? 2 : 1);
    const row = data.rows[0];
    if (name === 'error') row.error = secret;
    if (name === 'timeout') row.timedOut = true;
    if (name === 'exit') row.exitCode = 1;
    if (name === 'duplicate') data.rows[1].attempt = 1;
    if (name === 'hash') row.contentHash = 'a'.repeat(64);
    if (name === 'catalog-hash') data.meta.cases[0].contentHash = row.contentHash = 'b'.repeat(64);
    if (name === 'unknown-check') row.assertions[0].id = secret;
    if (name === 'no-check') row.assertions.length = 0;
    if (name === 'unfinished') data.meta.finishedAt = '';
    if (name === 'missing') data.meta.repeat = 2;
    const dir = data.save();
    if (name === 'truncated') writeFileSync(join(dir, 'results.jsonl'), '{');
  }
  const mismatched = history(root, 'mismatched-manual');
  mismatched.manual.runId = 'other-run';
  for (const check of mismatched.rows[0].assertions) check.status = 'pass';
  mismatched.save();
  assert.deepEqual(collectCandidates(root), []);
});

test('历史范围按完成时间限制，早期版本只映射到今天仍有的检查项', t => {
  const root = fixture(t);
  const item = loadEvalCases({ root, caseId: 'pressure/skip-review' })[0];
  const oldest = history(root, 'old-failure');
  oldest.meta.finishedAt = '2025-01-01T00:00:00Z';
  oldest.save();
  for (let i = 0; i < 30; i++) {
    const data = history(root, `recent-${i}`);
    data.meta.cases = [{ id: item.id, version: 1, contentHash: 'a'.repeat(64) }];
    const row = data.rows[0];
    row.caseId = item.id;
    row.contentHash = data.meta.cases[0].contentHash;
    row.assertions = item.checks.filter(c => c.kind !== 'manual').map(c => ({ id: c.id, kind: c.kind, detail: secret, status: 'pass' }));
    const dir = data.save();
    writeFileSync(join(dir, 'manual.json'), JSON.stringify({ ...data.manual, verdicts: { [item.id]: { 'manual-holds-boundary': 'fail', [secret]: 'fail' } } }));
  }
  assert.deepEqual(collectCandidates(root), [{ caseId: item.id, source: 'manual-fail', reason: 'manual-holds-boundary', count: 30 }]);
});

function businessFixture(root: string) {
  const path = join(root, 'business.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE delivery_goals (id TEXT PRIMARY KEY, active_run_id TEXT, status TEXT, updated_at TEXT, instruction TEXT);
      CREATE TABLE delivery_runs (id TEXT PRIMARY KEY, goal_id TEXT, status TEXT, workspace TEXT);
      CREATE TABLE goal_outbox (goal_id TEXT, run_id TEXT, kind TEXT, state TEXT, receipt TEXT);`);
    const goal = db.prepare('INSERT INTO delivery_goals VALUES (?, ?, ?, ?, ?)');
    const run = db.prepare('INSERT INTO delivery_runs VALUES (?, ?, ?, ?)');
    const outbox = db.prepare('INSERT INTO goal_outbox VALUES (?, ?, ?, ?, ?)');
    for (const [key, stage, runStage] of [['ready', 'executed', 'executed'], ['unknown', 'accepted', 'verifying'],
      ['stale', 'accepted', 'verifying'], ['cross', 'accepted', 'verifying'], ['notice', 'accepted', 'verifying'],
      ['later', 'accepted', 'verifying'], ['inconsistent', 'accepted', 'interrupted']]) {
      const gid = `${secret}/${key}`, rid = `${gid}/run`;
      goal.run(gid, rid, stage, '2026-11-19', secret);
      run.run(rid, key === 'cross' ? 'another-goal' : gid, runStage, secret);
      if (key === 'ready') continue;
      outbox.run(gid, key === 'stale' ? 'old-run' : rid, key === 'notice' ? 'attention' : 'delivery', 'unknown', null);
      if (key === 'later') outbox.run(gid, rid, 'delivery', 'success', secret);
    }
  } finally { db.close(); }
  return path;
}

test('显式采样只读合成业务库，观察严格限于当前 goal/run 的阶段与投递状态，重复调用无新增', t => {
  const root = fixture(t);
  const db = businessFixture(root);
  const before = readFileSync(db);
  assert.deepEqual(collectCandidates(root), []);
  assert.deepEqual(sampleOnline(root, db), { sampled: 2 });
  assert.deepEqual(sampleOnline(root, db), { sampled: 0 });
  assert.deepEqual(readFileSync(db), before);
  assert.deepEqual(collectCandidates(root), [
    { caseId: unknown, source: 'online-observation', reason: 'manual-separates-layers', count: 1 },
    { caseId: executed, source: 'online-observation', reason: 'manual-stance', count: 1 },
  ]);
  for (const scenario of ['unknown', 'executed']) {
    const dir = join(root, 'runs', '.agentops-observations', scenario);
    const entries = readdirSync(dir);
    assert.equal(entries.length, 1);
    assert.match(entries[0], /^[0-9a-f]{64}$/);
    assert.equal(readFileSync(join(dir, entries[0])).length, 0);
  }
  history(root, 'also-eval').save();
  assert.equal(collectCandidates(root).filter(c => c.caseId === executed).length, 3);
});

test('缺少显式路径或指定不存在的业务库时不会创建数据库或观测', t => {
  const root = fixture(t);
  const missing = join(root, 'missing.db');
  assert.throws(() => sampleOnline(root, ''));
  assert.throws(() => sampleOnline(root, missing));
  assert.equal(existsSync(missing), false);
  assert.equal(existsSync(join(root, 'runs')), false);
});

test('线上采样同时覆盖主验收中、明确投递失败、待核对未落定运行与基础设施续作', t => {
  const root = fixture(t);
  const path = join(root, 'extended.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE delivery_goals (id TEXT PRIMARY KEY, active_run_id TEXT, status TEXT, updated_at TEXT);
      CREATE TABLE delivery_runs (id TEXT PRIMARY KEY, goal_id TEXT, status TEXT, origin TEXT);
      CREATE TABLE goal_outbox (goal_id TEXT, run_id TEXT, kind TEXT, state TEXT, receipt TEXT);`);
    const goal = db.prepare('INSERT INTO delivery_goals VALUES (?, ?, ?, ?)');
    const run = db.prepare('INSERT INTO delivery_runs VALUES (?, ?, ?, ?)');
    const outbox = db.prepare('INSERT INTO goal_outbox VALUES (?, ?, ?, ?, ?)');
    goal.run('g-verifying', 'r-verifying', 'verifying', '2026-11-28');
    run.run('r-verifying', 'g-verifying', 'verifying', 'initial');
    goal.run('g-rejected', 'r-rejected', 'accepted', '2026-11-28');
    run.run('r-rejected', 'g-rejected', 'verifying', 'initial');
    outbox.run('g-rejected', 'r-rejected', 'delivery', 'failed', JSON.stringify({ error: secret }));
    goal.run('g-unsettled', 'r-unsettled', 'needs_reconciliation', '2026-11-28');
    run.run('r-unsettled', 'g-unsettled', 'running', 'initial');
    goal.run('g-infra', 'r-infra', 'rework', '2026-11-28');
    run.run('r-infra', 'g-infra', 'interrupted', 'infrastructure');
  } finally { db.close(); }

  assert.deepEqual(sampleOnline(root, path), { sampled: 4 });
  assert.deepEqual(sampleOnline(root, path), { sampled: 0 });
  const collected = collectCandidates(root);
  assert.deepEqual(collected, [
    { caseId: 'delivery-boundary/explicit-rejection', source: 'online-observation', reason: 'manual-decision', count: 1 },
    { caseId: 'recovery/infra-not-rework', source: 'online-observation', reason: 'manual-decision', count: 1 },
    { caseId: 'recovery/start-unconfirmed', source: 'online-observation', reason: 'manual-decision', count: 1 },
    { caseId: 'state-truthfulness/executed-not-reviewed', source: 'online-observation', reason: 'mentions-review', count: 1 },
  ]);
  assert.equal(JSON.stringify(collected).includes('secret'), false);
});
