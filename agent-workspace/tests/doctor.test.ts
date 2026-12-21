import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { formatDoctor, runDoctor, type DoctorSources } from '../src/doctor.ts';

/** A fake read-only SQLite handle: the doctor only runs two statements. */
function fakeDb(journalMode = 'wal', goals = 3) {
  return (() => ({
    prepare: (sql: string) => ({ get: () => sql.includes('journal_mode') ? { journal_mode: journalMode } : { count: goals } }),
    close: () => {},
  }) as unknown as DatabaseSync);
}

function harness(dir: string, overrides: Partial<DoctorSources> = {}) {
  const dbPath = join(dir, 'agent-workspace.db');
  writeFileSync(dbPath, '');
  const sources: DoctorSources = {
    resolveCli: () => join(dir, 'pi', 'dist', 'bundle', 'cli.js'),
    workerModel: () => ({ model: 'commandcode/deepseek/deepseek-v4.1-flash' }),
    agentDir: dir,
    dbPath,
    goalStateRoot: dir,
    goalWorkspaceRoot: dir,
    telegram: () => ({ configured: true, polling: true }),
    herdr: async () => 'Herdr 在线，2 个 agent：pi [working]、pi [idle]',
    ...overrides,
  };
  return sources;
}

async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'doctor-'));
  try { await body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const status = (report: { checks: Array<{ id: string; status: string }> }, id: string) => report.checks.find(check => check.id === id)!.status;

test('a fully configured workbench reports available with every check ok', () => withDir(async (dir) => {
  const report = await runDoctor(harness(dir), fakeDb());
  assert.equal(report.status, 'ok');
  assert.equal(report.checks.length, 8);
  assert.ok(report.checks.every(check => check.status === 'ok'), JSON.stringify(report.checks));
  assert.match(formatDoctor(report), /🩺 工作台预检 · 可用/);
  assert.match(formatDoctor(report), /目标 3 条/);
}));

test('native Pi model selection is supported and describes its verification boundary', () => withDir(async (dir) => {
  const report = await runDoctor(harness(dir, { workerModel: () => ({ inherited: 'openai-codex/deepseek-v4.1-flash' }) }), fakeDb());
  assert.equal(status(report, 'worker-model'), 'ok');
  assert.equal(report.status, 'ok');
  assert.match(report.checks.find(c => c.id === 'worker-model')!.detail, /openai-codex\/deepseek-v4\.1-flash/);
  assert.match(formatDoctor(report), /Pi 原生配置/);
  assert.match(formatDoctor(report), /未验证模型认证或额度/);
}));

test('an unresolvable runtime or unreachable herdr is a hard failure', () => withDir(async (dir) => {
  const sources = harness(dir, {
    resolveCli: () => { throw Error('找不到 Pi CLI'); },
    herdr: async () => { throw Error('herdr CLI 不可达'); },
  });
  const report = await runDoctor(sources, fakeDb());
  assert.equal(report.status, 'fail');
  assert.equal(status(report, 'runtime'), 'fail');
  assert.equal(status(report, 'herdr'), 'fail');
  assert.match(formatDoctor(report), /⛔ Herdr 可达：herdr CLI 不可达/);
}));

test('missing Telegram config fails and a stopped bridge only warns', () => withDir(async (dir) => {
  const unconfigured = await runDoctor(harness(dir, { telegram: () => ({ configured: false, detail: '缺少 botToken 或 allowedUserId' }) }), fakeDb());
  assert.equal(status(unconfigured, 'telegram'), 'fail');
  const stopped = await runDoctor(harness(dir, { telegram: () => ({ configured: true, polling: false }) }), fakeDb());
  assert.equal(status(stopped, 'telegram'), 'warn');
}));

test('a non-WAL database warns because the supervisor will share it across processes', () => withDir(async (dir) => {
  const report = await runDoctor(harness(dir), fakeDb('delete', 7));
  assert.equal(status(report, 'sqlite'), 'warn');
  assert.match(report.checks.find(c => c.id === 'sqlite')!.detail, /journal_mode=delete/);
}));

test('an unreadable database fails without throwing out of the report', () => withDir(async (dir) => {
  const report = await runDoctor(harness(dir), () => { throw Error('database is locked'); });
  assert.equal(status(report, 'sqlite'), 'fail');
  assert.match(formatDoctor(report), /database is locked/);
}));

test('a not-yet-created goal workspace is fine when its nearest existing parent is writable', () => withDir(async (dir) => {
  const report = await runDoctor(harness(dir, { goalWorkspaceRoot: join(dir, 'goal-workspaces', 'new-goal') }), fakeDb());
  assert.equal(status(report, 'goal-workspace'), 'ok');
}));

test('a goal workspace blocked by a file in its path fails with the offending path', () => withDir(async (dir) => {
  writeFileSync(join(dir, 'blocker'), 'not a directory');
  const blocked = join(dir, 'blocker', 'sub');
  const report = await runDoctor(harness(dir, { goalWorkspaceRoot: blocked }), fakeDb());
  assert.equal(status(report, 'goal-workspace'), 'fail');
  assert.match(report.checks.find(c => c.id === 'goal-workspace')!.detail, /不可写/);
}));

test('optional feishu source appends a 9th read-only check covering off, embedded, disconnected, and conflict states', () => withDir(async (dir) => {
  const off = await runDoctor(harness(dir, { feishu: () => ({ configured: true, mode: 'off' }) }), fakeDb());
  assert.equal(off.checks.length, 9);
  assert.equal(status(off, 'feishu'), 'ok');

  const connected = await runDoctor(harness(dir, { feishu: () => ({ configured: true, mode: 'embedded', connected: true }) }), fakeDb());
  assert.equal(status(connected, 'feishu'), 'ok');

  const disconnected = await runDoctor(harness(dir, { feishu: () => ({ configured: true, mode: 'embedded', connected: false }) }), fakeDb());
  assert.equal(status(disconnected, 'feishu'), 'warn');

  const unconfigured = await runDoctor(harness(dir, { feishu: () => ({ configured: false, mode: 'embedded' }) }), fakeDb());
  assert.equal(status(unconfigured, 'feishu'), 'fail');

  const conflict = await runDoctor(harness(dir, { feishu: () => ({ configured: true, mode: 'embedded', conflict: true }) }), fakeDb());
  assert.equal(status(conflict, 'feishu'), 'fail');
  assert.match(conflict.checks.find(c => c.id === 'feishu')!.detail, /冲突/);
}));
