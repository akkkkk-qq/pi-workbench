// Isolated regression tests for the delivery contract: one declared Telegram file, one
// structured rule shared by the worker self-check, the supervisor, the acceptance gate and
// the upload, plus the two *different* failure shapes a delivery attempt can end in.
//
// Nothing here touches real goals, real chats or the live outbox: the Telegram transport is
// injected and the outbox is a throwaway database.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeliveryNotSentError, DeliveryOutcomeUnknownError, checkDeliveryArtifacts, deliveryTarget } from '../src/delivery-contract.mjs';
import { GoalEvents, deliveryFailureState } from '../src/goal-events.ts';
import { sendVerifiedTelegramDocument } from '../src/telegram-document-delivery.ts';

const WORKSPACE = 'C:\\ws';
const RUN = 'run-1';
const NAME = 'acceptance-report.md';

function target(overrides: { deliveryFileName?: string | null; workspace?: string; runId?: string } = {}) {
  return deliveryTarget({ deliveryFileName: NAME, workspace: WORKSPACE, runId: RUN, ...overrides });
}

test('交付约束：未声明时不施加约束，声明后给出唯一的报告路径', () => {
  assert.equal(deliveryTarget({}), undefined);
  assert.equal(deliveryTarget({ deliveryFileName: '   ' }), undefined);
  const declared = target()!;
  assert.equal(declared.fileName, NAME);
  assert.equal(declared.runId, RUN);
  assert.equal(declared.relativePath, `acceptance-reports/${RUN}/${NAME}`);
  assert.ok(declared.absolutePath.endsWith(join('acceptance-reports', RUN, NAME)));
  assert.equal(declared.problem, undefined);
  // A broken declaration must never silently become "nothing to check".
  assert.match(String(target({ deliveryFileName: '../escape.md' })!.problem), /单个普通文件名/);
  assert.match(String(target({ workspace: 'relative/path' })!.problem), /绝对工作区路径/);
  assert.match(String(target({ runId: '' })!.problem), /缺少 runId/);
});

test('交付约束：缺失与匹配不唯一都被拒绝，唯一匹配才算满足', () => {
  const declared = target()!;
  const check = (paths: string[]) => checkDeliveryArtifacts(declared, paths.map(path => ({ path })));

  assert.equal(checkDeliveryArtifacts(undefined, []).code, 'not_declared');
  assert.deepEqual(checkDeliveryArtifacts(undefined, []).ok, true);
  assert.equal(check(['C:\\ws\\smoke-report.md', 'C:\\ws\\notes.md']).code, 'missing');
  assert.match(check(['C:\\ws\\smoke-report.md']).detail, /交付文件缺失/);
  assert.equal(check(['C:\\ws\\a\\acceptance-report.md', 'C:\\ws\\b\\acceptance-report.md']).code, 'ambiguous');
  assert.match(check(['C:\\ws\\a\\acceptance-report.md', 'C:\\ws\\b\\acceptance-report.md']).detail, /匹配不唯一/);
  const ok = check([`C:\\ws\\acceptance-reports\\${RUN}\\${NAME}`]);
  assert.equal(ok.code, 'ok');
  assert.equal(ok.ok, true);
  // Location is not what is enforced: the upload matches on the base name, so a unique name
  // is enough — but a differently named file never is.
  assert.equal(check(['C:\\ws\\acceptance-report.md']).code, 'ok');
  assert.equal(checkDeliveryArtifacts(target({ workspace: 'nope' }), [{ path: 'C:\\ws\\acceptance-report.md' }]).code, 'unusable');
});

/** One artifact whose bytes match the receipt the run recorded. */
function artifactFixture(root: string) {
  const path = join(root, 'acceptance-report.md');
  const data = Buffer.from('# report\n');
  writeFileSync(path, data);
  writeFileSync(join(root, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 'synthetic', allowedUserId: 7 } } }));
  return { path, size: data.length, modifiedAt: new Date().toISOString(), sha256: createHash('sha256').update(data).digest('hex') };
}

test('投递失败分类：发送前失败与发送结果未知是两种结果', async () => {
  const root = mkdtempSync(join(tmpdir(), 'delivery-class-'));
  try {
    const artifact = artifactFixture(root);
    const json = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

    // Provably not sent: the artifact no longer matches the acceptance receipt.
    const changed = { ...artifact, sha256: 'deadbeef' };
    await assert.rejects(sendVerifiedTelegramDocument(root, changed, 'x', json({ ok: true })), (error: unknown) => {
      assert.ok(error instanceof DeliveryNotSentError);
      assert.equal(error.code, 'artifact_mismatch');
      assert.equal(error.sent, false);
      return true;
    });

    // Provably not sent: unreadable config / unusable target.
    const empty = mkdtempSync(join(tmpdir(), 'delivery-noconfig-'));
    try {
      await assert.rejects(sendVerifiedTelegramDocument(empty, artifact, 'x', json({ ok: true })), DeliveryNotSentError);
    } finally { rmSync(empty, { recursive: true, force: true }); }
    writeFileSync(join(root, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 't' } } }));
    await assert.rejects(sendVerifiedTelegramDocument(root, artifact, 'x', json({ ok: true })), DeliveryNotSentError);
    writeFileSync(join(root, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 't', allowedUserId: 7 } } }));

    // Explicit rejection by Telegram: the answer is negative, so nothing was delivered.
    await assert.rejects(sendVerifiedTelegramDocument(root, artifact, 'x', json({ ok: false, error_code:400, description: 'chat not found' }, 400)), (error: unknown) => {
      assert.ok(error instanceof DeliveryNotSentError);
      assert.equal(error.code, 'rejected');
      return true;
    });

    // Unknown: the request was issued and no usable answer came back.
    const throws = (async () => { throw new Error('socket hang up'); }) as unknown as typeof fetch;
    await assert.rejects(sendVerifiedTelegramDocument(root, artifact, 'x', throws), (error: unknown) => {
      assert.ok(error instanceof DeliveryOutcomeUnknownError, '网络中断必须记为结果未知');
      assert.equal(error.sent, 'unknown');
      return true;
    });
    const garbage = (async () => new Response('<html>gateway</html>', { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(sendVerifiedTelegramDocument(root, artifact, 'x', garbage), DeliveryOutcomeUnknownError);
    const incomplete = json({ ok: true, result: { message_id: 9 } });
    await assert.rejects(sendVerifiedTelegramDocument(root, artifact, 'x', incomplete), DeliveryOutcomeUnknownError);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('投递失败分类：只有可证明未发送的记录允许显式重投，unknown 一律不重投', () => {
  const events = new GoalEvents(':memory:');
  try {
    const runId = 'run-1';
    const id = events.enqueue('goal-1', runId, 'accepted', 'delivery');
    assert.equal(deliveryFailureState(new DeliveryNotSentError('交付文件不满足交付约束（missing）')), 'failed');
    assert.equal(deliveryFailureState(new DeliveryOutcomeUnknownError('发送结果未知')), 'unknown');
    assert.equal(deliveryFailureState(new Error('未归类')), 'unknown');

    // A `failed` record is claimable again only through the explicit retry path.
    let claim = events.claim(id)!;
    assert.ok(claim);
    events.finish(claim, deliveryFailureState(new DeliveryNotSentError('交付文件缺失')), { error: 'Error: 交付文件缺失', sent: false });
    assert.equal(events.status('goal-1')[0]!.state, 'failed');
    assert.equal(events.claim(id), undefined, 'failed 记录不会被自动重投');
    assert.equal(events.retryKnownUnsentDelivery(id), true);
    assert.equal(events.status('goal-1')[0]!.state, 'pending');
    claim = events.claim(id)!;
    assert.ok(claim, '显式重投后可以再次领取');

    // An unknown outcome is never resent: no automatic path, no explicit retry path.
    events.finish(claim, deliveryFailureState(new DeliveryOutcomeUnknownError('发送结果未知')), { error: 'Error: 发送结果未知' });
    assert.equal(events.status('goal-1')[0]!.state, 'unknown');
    assert.equal(events.retryKnownUnsentDelivery(id), false);
    assert.equal(events.claim(id), undefined, 'unknown 结果不得重发');
  } finally { events.close(); }
});
