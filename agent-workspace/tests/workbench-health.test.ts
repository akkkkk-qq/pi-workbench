import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createWorkbenchHealthReporter, observeFeishuOwnership, observeTelegramOwnership, WorkbenchHealthReporter, type WorkbenchObservation } from '../src/workbench-health.ts';
import { RELAY_AUTHORITIES_KEY, RELAY_OWNER_KEY, registerRelayAuthority } from '../src/internal-control.ts';

const observation = (): WorkbenchObservation => ({ sessionReady: true, activity: 'idle', controlRuntime: false,
  relayActive: false, telegram: { configured: true, ownership: 'unknown', transport: 'unverified' } });

test('reporter publishes lifecycle evidence and never serializes extra route or auth data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-receipt-'));
  const path = join(dir, 'health.json');
  const id = randomUUID();
  const reporter = new WorkbenchHealthReporter(path, id, () => ({ ...observation(), auth: 'DO_NOT_SERIALIZE',
    telegram: { ...observation().telegram, chatId: 12345 } }));
  try {
    reporter.start();
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).lifecycle, 'initializing');
    reporter.ready();
    const ready = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(ready.instanceId, id);
    assert.equal(ready.pid, process.pid);
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(ready.telegram.transport, 'unverified');
    assert.doesNotMatch(readFileSync(path, 'utf8'), /DO_NOT_SERIALIZE|chatId/);
    reporter.dispose();
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).lifecycle, 'stopped');
  } finally { reporter.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('reload fences old publishers and late old shutdown cannot overwrite the new generation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-reload-'));
  const path = join(dir, 'health.json');
  const old = new WorkbenchHealthReporter(path, 'boot', observation);
  const current = new WorkbenchHealthReporter(path, 'boot', observation);
  try {
    old.start(); old.ready();
    current.start(); current.ready();
    old.failed(); old.publish(); old.dispose();
    const receipt = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(receipt.generation, current.generation);
    assert.equal(receipt.lifecycle, 'ready');
  } finally { old.dispose(); current.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('initialization failure survives disposal; a broken diagnostic writer and sink are isolated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-failure-'));
  const path = join(dir, 'health.json');
  const reporter = new WorkbenchHealthReporter(path, 'boot', observation);
  const blocker = join(dir, 'not-a-directory');
  writeFileSync(blocker, 'fixture');
  let warnings = 0;
  const broken = new WorkbenchHealthReporter(join(blocker, 'health.json'), 'boot', observation, () => 1000,
    () => { warnings++; throw Error('broken sink'); });
  try {
    reporter.start(); reporter.failed(); reporter.dispose();
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).lifecycle, 'failed');
    assert.doesNotThrow(() => { broken.start(); broken.ready(); broken.publish(); broken.dispose(); });
    assert.equal(warnings, 1, 'repeated failures are rate limited');
  } finally { reporter.dispose(); broken.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('transient rename errors retry the atomic replacement and keep the previous receipt readable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-rename-retry-'));
  const path = join(dir, 'health.json');
  const previous = JSON.stringify({ instanceId: 'previous' });
  writeFileSync(path, previous);

  const errors = ['EPERM', 'EBUSY', 'EACCES'];
  const priorReceipts: string[] = [];
  const delays: number[] = [];
  let warnings = 0;
  const reporter = new WorkbenchHealthReporter(path, 'current', observation, Date.now, () => { warnings++; }, {
    rename: (from, to) => {
      priorReceipts.push(readFileSync(to, 'utf8'));
      const code = errors.shift();
      if (code) throw Object.assign(new Error(code), { code });
      renameSync(from, to);
    },
    wait: ms => { delays.push(ms); },
  });
  try {
    reporter.start();
    assert.deepEqual(delays, [5, 15, 30]);
    assert.deepEqual(priorReceipts, [previous, previous, previous, previous]);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).instanceId, 'current');
    assert.deepEqual(readdirSync(dir), ['health.json']);
    assert.equal(warnings, 0);
  } finally { reporter.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('a non-transient rename error fails immediately and removes the temporary receipt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-rename-failure-'));
  const path = join(dir, 'health.json');
  const delays: number[] = [];
  let attempts = 0;
  let warnings = 0;
  const reporter = new WorkbenchHealthReporter(path, 'boot', observation, Date.now, () => { warnings++; }, {
    rename: () => {
      attempts++;
      throw Object.assign(new Error('disk is full'), { code: 'ENOSPC' });
    },
    wait: ms => { delays.push(ms); },
  });
  try {
    assert.doesNotThrow(() => reporter.start());
    assert.equal(attempts, 1);
    assert.deepEqual(delays, []);
    assert.equal(warnings, 1);
    assert.deepEqual(readdirSync(dir), []);
  } finally { reporter.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('exhausted rename retries preserve the receipt, remove temporary files and rate-limit errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-rename-exhausted-'));
  const path = join(dir, 'health.json');
  const delays: number[] = [];
  let now = 1000;
  let blocked = false;
  let failedAttempts = 0;
  let warnings = 0;
  const reporter = new WorkbenchHealthReporter(path, 'boot', observation, () => now, () => { warnings++; }, {
    rename: (from, to) => {
      if (!blocked) {
        renameSync(from, to);
        return;
      }
      failedAttempts++;
      throw Object.assign(new Error('receipt is locked'), { code: 'EBUSY' });
    },
    wait: ms => { delays.push(ms); },
  });
  try {
    reporter.start();
    const previous = readFileSync(path, 'utf8');
    blocked = true;

    assert.doesNotThrow(() => reporter.ready());
    assert.equal(warnings, 1);
    assert.equal(failedAttempts, 5);
    assert.deepEqual(delays, [5, 15, 30, 50]);
    assert.deepEqual(readdirSync(dir), ['health.json']);

    now += 59999;
    assert.doesNotThrow(() => reporter.publish());
    assert.equal(warnings, 1);
    now += 1;
    assert.doesNotThrow(() => reporter.publish());
    assert.equal(warnings, 2);
    assert.equal(readFileSync(path, 'utf8'), previous);
    assert.deepEqual(readdirSync(dir), ['health.json']);
  } finally { reporter.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

test('only an explicitly launcher-managed main instance can create a reporter', () => {
  const keys = ['PI_AGENT_WORKSPACE_ROLE', 'PI_AGENT_WORKBENCH_INSTANCE_ID', 'PI_AGENT_WORKBENCH_HEALTH_PATH'] as const;
  const prior = keys.map(key => process.env[key]);
  try {
    process.env.PI_AGENT_WORKSPACE_ROLE = 'interactive';
    process.env.PI_AGENT_WORKBENCH_INSTANCE_ID = randomUUID();
    process.env.PI_AGENT_WORKBENCH_HEALTH_PATH = join(tmpdir(), '.runtime', 'workbench-health.json');
    assert.equal(createWorkbenchHealthReporter(observation, () => {}), undefined);
    process.env.PI_AGENT_WORKSPACE_ROLE = 'main';
    assert.ok(createWorkbenchHealthReporter(observation, () => {}));
    process.env.PI_AGENT_WORKBENCH_HEALTH_PATH = join(tmpdir(), 'auth.json');
    assert.equal(createWorkbenchHealthReporter(observation, () => {}), undefined);
  } finally { keys.forEach((key, index) => { if (prior[index] === undefined) delete process.env[key]; else process.env[key] = prior[index]; }); }
});

test('only the live same-process, same-session capability proves relay ownership', () => {
  const root = globalThis as unknown as Record<symbol, unknown>;
  const previous = root[RELAY_OWNER_KEY];
  try {
    delete root[RELAY_OWNER_KEY];
    assert.equal(observeTelegramOwnership('s'), 'unknown');
    root[RELAY_OWNER_KEY] = () => undefined;
    assert.equal(observeTelegramOwnership('s'), 'not_held');
    root[RELAY_OWNER_KEY] = () => ({ pid: process.pid, sessionId: 's' });
    assert.equal(observeTelegramOwnership('s'), 'held');
    assert.equal(observeTelegramOwnership('other'), 'unknown');
    root[RELAY_OWNER_KEY] = () => ({ pid: process.pid + 1, sessionId: 's' });
    assert.equal(observeTelegramOwnership('s'), 'unknown');
    root[RELAY_OWNER_KEY] = () => { throw Error('broken provider'); };
    assert.equal(observeTelegramOwnership('s'), 'unknown');
  } finally { if (previous === undefined) delete root[RELAY_OWNER_KEY]; else root[RELAY_OWNER_KEY] = previous; }
});

test('optional channels allowlist publishes feishu health without ever leaking secrets or chatId', () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-channels-'));
  const path = join(dir, 'health.json');
  const id = randomUUID();
  const root = globalThis as unknown as Record<symbol, unknown>;
  const prevAuth = root[RELAY_AUTHORITIES_KEY];
  delete root[RELAY_AUTHORITIES_KEY];
  const unreg = registerRelayAuthority('feishu', () => ({
    channel: 'feishu', pid: process.pid, profile: 'default', sessionId: 's-1',
    generation: 'fs-1', epoch: 1, targetKey: 'oc_secret_chat', idle: true,
  }));
  const reporter = new WorkbenchHealthReporter(path, id, () => ({
    ...observation(),
    channels: {
      telegram: { configured: false, ownership: 'not_held', transport: 'unverified', chatId: 99999 } as any,
      feishu: {
        configured: true, mode: 'embedded', ownership: observeFeishuOwnership('s-1'), transport: 'connected',
        appSecret: 'SHOULD_NOT_LEAK', token: 'SECRET_TOKEN', chatId: 'oc_secret_chat',
      } as any,
    },
  }));
  try {
    assert.equal(observeFeishuOwnership('s-1'), 'held');
    assert.equal(observeFeishuOwnership('other'), 'absent');
    reporter.start();
    reporter.ready();
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed.telegram, { configured: true, ownership: 'unknown', transport: 'unverified' });
    assert.deepEqual(parsed.channels, {
      telegram: { configured: false, ownership: 'not_held', transport: 'unverified' },
      feishu: { configured: true, mode: 'embedded', ownership: 'held', transport: 'connected' },
    });
    assert.doesNotMatch(raw, /SHOULD_NOT_LEAK|SECRET_TOKEN|oc_secret_chat|chatId|appSecret/);
  } finally {
    reporter.dispose();
    unreg();
    if (prevAuth === undefined) delete root[RELAY_AUTHORITIES_KEY]; else root[RELAY_AUTHORITIES_KEY] = prevAuth;
    rmSync(dir, { recursive: true, force: true });
  }
});
