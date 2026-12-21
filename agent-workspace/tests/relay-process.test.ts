import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RelayInbox } from '../src/relay-inbox.ts';

test('two Windows processes sharing SQLite claim one relay event once', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-process-'));
  const dbPath = join(dir, 'relay.db');
  const inbox = new RelayInbox(dbPath);
  const eventId = inbox.enqueue({ kind: 'result', subject: 'process-race' });
  const script = join(import.meta.dirname, 'fixtures', 'relay-claim-child.mjs');
  const children: ChildProcess[] = [];
  try {
    for (const generation of ['first', 'second']) {
      children.push(fork(script, [dbPath, eventId, generation], {
        cwd: join(import.meta.dirname, '..'),
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      }));
    }
    const ready = await Promise.all(children.map(async (child) => (await once(child, 'message'))[0]));
    assert.deepEqual(ready, [{ ready: true }, { ready: true }]);
    const outcomes = children.map(async (child) => (await once(child, 'message'))[0] as {
      claimed?: boolean; error?: string; generation: string;
    });
    for (const child of children) child.send('go');
    const results = await Promise.all(outcomes);
    assert.equal(results.filter((result) => result.claimed).length, 1, JSON.stringify(results));
    assert.ok(results.every((result) => !result.error), JSON.stringify(results));
    assert.equal(inbox.get(eventId)?.state, 'enqueued');
    assert.equal(inbox.get(eventId)?.attempts, 1);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
