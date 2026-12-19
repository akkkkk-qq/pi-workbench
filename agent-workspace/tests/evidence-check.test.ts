import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evidenceMain, observeEvidence, simulateEvidence } from '../src/evidence-check.ts';

test('evidence scenarios retain unknown states and observation never changes the database', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-check-test-'));
  try {
    const result = await simulateEvidence(root);
    const database = join(root, 'delivery.db');
    const before = readFileSync(database);
    const snapshot = observeEvidence(database, String(result.snapshot.goal.id));
    assert.deepEqual(readFileSync(database), before);
    assert.equal(snapshot.recovery, 'unknown');
    assert.equal(snapshot.receipt.state, 'unknown');
    assert.equal(result.checks.length, 5);
    assert.throws(() => observeEvidence(database, 'missing'));
    assert.deepEqual(readFileSync(database), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('live action flags and malformed arguments fail closed', async () => {
  for (const args of [['--send'], ['--interrupt'], ['--live'], ['--observe'], ['--observe', 'db', 'goal', '--send']]) {
    await assert.rejects(evidenceMain(args), /not supported/);
  }
});
