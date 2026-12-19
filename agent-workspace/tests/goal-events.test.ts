import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GoalEvents } from '../src/goal-events.ts';

test('exclusive claims, crash recovery and stale ACK protection survive restart', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'outbox-')), 'state.db');
  const a = new GoalEvents(path), b = new GoalEvents(path);
  try {
    const id = a.enqueue('goal', 'run', 'running', 'reconcile');
    const first = a.claim(id, 1000)!;
    assert.ok(first);
    assert.equal(b.claim(id, 1000), undefined);
    const next = b.claim(id, 62000)!;
    assert.ok(next);
    a.finish(first, 'success', {}, 62000);
    b.finish(next, 'pending', {}, 62000);
    assert.equal(a.claim(id, 62000), undefined);
    assert.ok(a.claim(id, 93000));
  } finally { a.close(); b.close(); }
  const c = new GoalEvents(path);
  try { assert.ok(c.claim(JSON.stringify(['goal','run','reconcile','']), 154000)); } finally { c.close(); }
});

test('expired physical send stays unknown and is never blindly resent', () => {
  const queue = new GoalEvents(':memory:');
  try {
    const id = queue.enqueue('goal','run','accepted','delivery');
    assert.ok(queue.claim(id, 1000));
    assert.equal(queue.claim(id, 62000), undefined);
    assert.equal(queue.claim(id, 999999), undefined);
    assert.equal(queue.enqueue('goal','run','accepted','delivery'), id);
  } finally { queue.close(); }
});

test('manual retry is limited to a proven pre-send target failure', () => {
  const queue = new GoalEvents(':memory:');
  try {
    const id = queue.enqueue('goal', 'run', 'accepted', 'delivery');
    const first = queue.claim(id)!;
    queue.finish(first, 'unknown', {error: 'Error: target-unavailable: Telegram delivery aggregate target is unavailable.'});
    assert.equal(queue.claim(id), undefined);
    assert.equal(queue.retryKnownUnsentDelivery(id), true);
    const retried = queue.claim(id);
    assert.ok(retried);
    queue.finish(retried, 'unknown', {error: 'Error: network timed out after send'});
    assert.equal(queue.retryKnownUnsentDelivery(id), false);
    assert.equal(queue.claim(id), undefined);
  } finally { queue.close(); }
});

test('obsolete run events are discarded while uncertain sends are preserved', () => {
  const queue = new GoalEvents(':memory:');
  try {
    const old = queue.enqueue('goal','old','running','reconcile');
    const send = queue.enqueue('goal','old','accepted','delivery');
    queue.claim(send,1000);
    queue.discardStale(() => ({activeRunId:'new',status:'running'}));
    assert.equal(queue.claim(old,1000),undefined);
    assert.equal(queue.status('goal')[0].state,'sending');
  } finally { queue.close(); }
});

test('legacy-aware attention claim recovers after a real database lock before physical send', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-attention-lock-'));
  const path = join(dir, 'state.db');
  const queue = new GoalEvents(path);
  const blocker = new DatabaseSync(path);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    queue.db.exec('PRAGMA busy_timeout=0');
    assert.throws(() => queue.claimAttention('g', 'r', 'cancelling',
      'cancellation_identity_unknown', ['default']), /locked/i);
    assert.equal((queue.db.prepare("SELECT count(*) AS n FROM goal_outbox").get() as {n: number}).n, 0,
      'a failed claim must not leave a row that pretends a send started');
    blocker.exec('ROLLBACK');
    const claim = queue.claimAttention('g', 'r', 'cancelling',
      'cancellation_identity_unknown', ['default']);
    assert.ok(claim, 'the same notice must remain retryable after the lock clears');
    queue.finish(claim!, 'success', { messageId: 1 });
    assert.equal(queue.status('g')[0].state, 'success');
  } finally {
    try { blocker.close(); } catch {}
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a commit that collides with a reader rolls back and leaves the connection usable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-commit-'));
  const queue = new GoalEvents(join(dir, 'state.db'));
  const reader = new DatabaseSync(join(dir, 'state.db'));
  try {
    const id = queue.enqueue('g1', 'r1', 'running', 'attention', 'bucket');
    // A reader holding a shared lock makes COMMIT fail: in rollback-journal mode the writer got
    // RESERVED but cannot take the EXCLUSIVE lock it needs to commit. This is the real shape of
    // the reported hole - the failed COMMIT leaves the transaction open.
    reader.exec('BEGIN DEFERRED');
    reader.prepare('SELECT * FROM goal_outbox').all();
    queue.db.exec('PRAGMA busy_timeout=0');

    assert.throws(() => queue.claim(id), /locked/i, 'the collision must reach the caller');
    // Rolled back, not left half-applied inside an open transaction.
    assert.equal(queue.status('g1')[0].state, 'pending', 'the failed attempt must not survive as a partial write');

    // The point of the fix: the next tick can retry on the same connection.
    reader.exec('ROLLBACK');
    const claim = queue.claim(id);
    assert.equal(claim?.id, id, 'the retry must be able to claim the same row');
    assert.equal(queue.status('g1')[0].state, 'sending');
    queue.finish(claim!, 'success', { ok: true });
    assert.equal(queue.status('g1')[0].state, 'success');
  } finally {
    try { reader.close(); } catch { /* already closed */ }
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
