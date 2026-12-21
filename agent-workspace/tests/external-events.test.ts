import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExternalEventError,
  ExternalEventStore,
  redactPayload,
  type IngestInput,
} from '../src/external-events.ts';
import { createExternalEventHandlers, type ExternalEventHandler } from '../src/external-event-handlers.ts';
import { ExternalEventDispatcher } from '../src/external-event-dispatcher.ts';
import { startWebhookIngress } from '../src/webhook-ingress.ts';
import { signWebhookPayload, verifyWebhookSignature } from '../src/webhook-signature.ts';
import {
  applicationApprovalToolAllowed,
  applicationApprovalValid,
  applicationApprovedId,
  applicationApprovedSubject,
  applicationDraftGoal,
  applicationGoalId,
  renderApplicationApproval,
} from '../src/application-approval-relay.ts';
import { RelayInbox } from '../src/relay-inbox.ts';

interface Clock {
  now: () => number;
  advance: (ms: number) => void;
}

function makeClock(start = 1_700_000_000_000): Clock {
  let value = start;
  return { now: () => value, advance: ms => { value += ms; } };
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function ingest(
  store: ExternalEventStore,
  clock: Clock,
  input: {
    payload: unknown;
    eventType?: string;
    key?: string;
    source?: string;
    body?: string;
  },
): ReturnType<ExternalEventStore['ingest']> {
  const body = input.body ?? JSON.stringify(input.payload);
  const request: IngestInput = {
    source: input.source ?? 'test',
    eventType: input.eventType ?? 'application.submitted',
    idempotencyKey: input.key ?? randomUUID(),
    payloadSha256: sha(body),
    payload: input.payload,
    signatureTs: Math.floor(clock.now() / 1000),
  };
  return store.ingest(request);
}

test('外部事件入库幂等、冲突和脱敏', () => {
  const store = new ExternalEventStore(':memory:');
  try {
    const clock = makeClock();
    const payload = { title: 'hello', token: 'super-secret', nested: { password: 'x', ok: 1 } };
    const first = ingest(store, clock, { payload, key: 'k1' });
    assert.equal(first.kind, 'created');
    const event = store.getEvent(first.event.id);
    assert.ok(event);
    assert.deepEqual(event.payload, { title: 'hello', token: '[redacted]', nested: { password: '[redacted]', ok: 1 } });

    const duplicate = ingest(store, clock, { payload, key: 'k1' });
    assert.equal(duplicate.kind, 'duplicate');
    assert.equal(duplicate.event.id, first.event.id);

    const conflict = ingest(store, clock, { payload: { ...payload, title: 'other' }, key: 'k1' });
    assert.equal(conflict.kind, 'conflict');
    assert.equal(store.counts().verified, 1);
    assert.equal(redactPayload({ password: 'x' }), '{"password":"[redacted]"}');
  } finally {
    store.close();
  }
});

test('事件领取使用租约，可重试错误回到 verified', () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { leaseMs: 1_000, now: clock.now });
  try {
    const result = ingest(store, clock, { payload: { title: 'x' } });
    const first = store.claimNext(clock.now());
    assert.ok(first);
    assert.equal(first.event.state, 'processing');
    assert.equal(first.attempt, 1);
    assert.equal(store.claimNext(clock.now()), undefined);

    assert.equal(store.complete(first.event.id, 'wrong-token', { state: 'handled', summary: 'x' }), false);
    assert.equal(store.retry(first.event.id, first.token, {
      nextAt: clock.now() + 500,
      errorClass: 'network',
      lastError: 'retry later',
    }), true);
    assert.equal(store.getEvent(first.event.id)?.state, 'verified');
    assert.equal(store.claimNext(clock.now()), undefined);

    clock.advance(501);
    const second = store.claimNext(clock.now());
    assert.ok(second);
    assert.equal(second.attempt, 2);
    assert.equal(store.complete(second.event.id, second.token, {
      state: 'handled',
      summary: 'done',
      result: { ok: true },
    }), true);
    assert.equal(store.getEvent(result.event.id)?.state, 'handled');
    assert.deepEqual(store.getEvent(result.event.id)?.result, { ok: true });
  } finally {
    store.close();
  }
});

test('租约过期的处理中事件按处理器声明恢复或转 unknown', () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { leaseMs: 1_000, now: clock.now });
  try {
    const application = ingest(store, clock, { payload: { title: 'a' }, eventType: 'application.submitted' });
    const content = ingest(store, clock, { payload: { title: 'b' }, eventType: 'content.published' });
    const first = store.claimNext(clock.now());
    const second = store.claimNext(clock.now());
    assert.ok(first);
    assert.ok(second);
    assert.deepEqual(new Set([first.event.id, second.event.id]), new Set([application.event.id, content.event.id]));

    clock.advance(1_001);
    const recovered = store.recoverExpired(type => type === 'application.submitted', clock.now());
    assert.deepEqual(recovered, { retried: 1, unknown: 1 });
    assert.equal(store.getEvent(application.event.id)?.state, 'verified');
    assert.equal(store.getEvent(content.event.id)?.state, 'unknown');
  } finally {
    store.close();
  }
});

test('申请入库幂等、通知账本和决定记录', () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { now: clock.now });
  try {
    const event = ingest(store, clock, {
      payload: { applicationId: 'a-1', name: '张三', email: 'z@example.com', request: '合作' },
      key: 'app-1',
    });
    const first = store.submitApplication({
      eventId: event.event.id,
      source: 'test',
      externalId: 'a-1',
      name: '张三',
      contact: 'z@example.com',
      request: '合作',
    });
    assert.equal(first.created, true);
    assert.equal(first.application.noticeState, 'pending');

    const duplicate = store.submitApplication({
      eventId: event.event.id,
      source: 'test',
      externalId: 'a-1',
      name: '张三',
      contact: 'z@example.com',
      request: '合作',
    });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.application.id, first.application.id);

    assert.equal(store.beginApplicationNotice(first.application.id), true);
    assert.equal(store.beginApplicationNotice(first.application.id), false);
    assert.equal(store.getApplication(first.application.id)?.noticeState, 'unknown');
    store.markApplicationNotified(first.application.id, { messageIds: ['1'] });
    assert.equal(store.getApplication(first.application.id)?.noticeState, 'success');
    assert.deepEqual(store.getApplication(first.application.id)?.noticeReceipt, { messageIds: ['1'] });

    assert.equal(store.countApplications('pending_review'), 1);
    const decided = store.decideApplication(first.application.id, 'approved', {
      evidence: '用户明确说可以',
      reason: '符合条件',
      decidedBy: 'test',
    });
    assert.equal(decided.status, 'approved');
    assert.equal(store.countApplications('pending_review'), 0);
    assert.equal(store.countApplications('approved'), 1);
    assert.throws(
      () => store.decideApplication(first.application.id, 'rejected', { evidence: 'again', decidedBy: 'test' }),
      /不能重复决定/u,
    );
    assert.throws(
      () => store.submitApplication({
        eventId: event.event.id,
        source: 'test',
        externalId: 'a-1',
        name: '张三',
        contact: 'z@example.com',
        request: '合作',
        sourceUrl: 'http://example.com/apply',
      }),
      /HTTPS/u,
    );
  } finally {
    store.close();
  }
});

test('服务账号只登记引用并检查健康', () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { now: clock.now });
  const directory = mkdtempSync(join(tmpdir(), 'work-pi-external-events-'));
  const keyFile = join(directory, 'credential.txt');
  writeFileSync(keyFile, 'not-a-real-secret');
  try {
    const env = store.registerServiceAccount({
      service: 'resend',
      label: 'primary',
      credentialRef: 'env:PI_AGENT_TEST_WEBHOOK_TOKEN',
      expiresAt: new Date(clock.now() + 86_400_000).toISOString(),
    });
    assert.equal(env.health.configured, 'no');
    assert.equal(env.health.expired, false);
    assert.ok((env.health.expiresInDays ?? 0) >= 1);

    process.env.PI_AGENT_TEST_WEBHOOK_TOKEN = 'configured';
    assert.equal(store.getServiceAccount(env.id)?.health.configured, 'yes');
    delete process.env.PI_AGENT_TEST_WEBHOOK_TOKEN;

    const file = store.registerServiceAccount({
      service: 'r2',
      label: 'publish',
      credentialRef: `file:${keyFile}`,
    });
    assert.equal(file.health.configured, 'yes');

    const rotated = store.rotateServiceAccount(file.id);
    assert.equal(rotated.state, 'active');
    assert.ok(rotated.lastRotatedAt);
    const revoked = store.revokeServiceAccount(file.id, '不再使用');
    assert.equal(revoked.state, 'revoked');
    assert.throws(() => store.rotateServiceAccount(file.id), /不能通过轮换/u);

    assert.throws(
      () => store.registerServiceAccount({ service: 'x', label: 'y', credentialRef: 'sk-abcdefghijklmnop' }),
      /凭据引用/u,
    );
    assert.throws(
      () => store.registerServiceAccount({
        service: 'x',
        label: 'y',
        credentialRef: 'env:OK',
        notes: 'sk-abcdefghijklmnopqrstuvwx',
      }),
      /凭据值/u,
    );
  } finally {
    store.close();
    delete process.env.PI_AGENT_TEST_WEBHOOK_TOKEN;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('申请处理器只登记待审并通知，不自动批准', async () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { now: clock.now });
  try {
    const handler = createExternalEventHandlers().find(item => item.eventType === 'application.submitted');
    assert.ok(handler);
    const messages: string[] = [];
    ingest(store, clock, {
      payload: { applicationId: 'a-2', name: '李四', email: 'l@example.com', request: '申请试用' },
    });
    const claim = store.claimNext(clock.now());
    assert.ok(claim);
    const outcome = await handler.handle(claim.event, {
      store,
      notify: async text => { messages.push(text); return { messageIds: ['101'] }; },
    });
    assert.equal(outcome.state, 'handled');
    assert.match(messages[0], /收到新申请/u);
    assert.match(messages[0], /申请 ID/u);
    const application = store.listApplications({ status: 'pending_review' })[0];
    assert.equal(application.status, 'pending_review');
    assert.equal(application.noticeState, 'success');
    assert.equal(store.countApplications('approved'), 0);

    // 同一申请再来一条不同幂等键的事件：只返回已有申请，不重复通知。
    ingest(store, clock, {
      payload: { applicationId: 'a-2', name: '李四', email: 'l@example.com', request: '申请试用' },
      key: 'app-2-duplicate',
    });
    const duplicateClaim = store.claimNext(clock.now());
    assert.ok(duplicateClaim);
    const duplicateOutcome = await handler.handle(duplicateClaim.event, {
      store,
      notify: async text => { messages.push(text); return { messageIds: ['102'] }; },
    });
    assert.equal(duplicateOutcome.state, 'handled');
    assert.equal(messages.length, 1);
  } finally {
    store.close();
  }
});

test('申请处理器的非法来源页是永久错误', async () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { now: clock.now });
  try {
    const handler = createExternalEventHandlers().find(item => item.eventType === 'application.submitted');
    assert.ok(handler);
    ingest(store, clock, {
      payload: {
        applicationId: 'a-bad',
        name: '测试',
        email: 'test@example.com',
        request: '合作',
        sourceUrl: 'http://example.com/apply',
      },
    });
    const claim = store.claimNext(clock.now());
    assert.ok(claim);
    await assert.rejects(
      () => handler.handle(claim.event, { store, notify: async () => ({ messageIds: ['1'] }) }),
      (error: unknown) => error instanceof ExternalEventError && error.kind === 'permanent',
    );
    assert.equal(store.listApplications().length, 0);
  } finally {
    store.close();
  }
});

test('申请通知失败保留 unknown，不自动重发', async () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { now: clock.now });
  try {
    const handler = createExternalEventHandlers().find(item => item.eventType === 'application.submitted');
    assert.ok(handler);
    ingest(store, clock, {
      payload: { applicationId: 'a-3', name: '王五', email: 'w@example.com', request: '合作' },
    });
    const claim = store.claimNext(clock.now());
    assert.ok(claim);
    const outcome = await handler.handle(claim.event, {
      store,
      notify: async () => { throw Error('telegram down'); },
    });
    assert.equal(outcome.state, 'unknown');
    assert.equal(store.complete(claim.event.id, claim.token, outcome), true);
    assert.equal(store.getEvent(claim.event.id)?.state, 'unknown');
    assert.equal(store.listApplications()[0].noticeState, 'unknown');

    const second = ingest(store, clock, {
      payload: { applicationId: 'a-3', name: '王五', email: 'w@example.com', request: '合作' },
    });
    assert.equal(second.kind, 'created');
    const secondClaim = store.claimNext(clock.now());
    assert.ok(secondClaim);
    let called = false;
    const secondOutcome = await handler.handle(secondClaim.event, {
      store,
      notify: async () => { called = true; return { messageIds: ['1'] }; },
    });
    assert.equal(secondOutcome.state, 'unknown');
    assert.equal(called, false);
  } finally {
    store.close();
  }
});

test('发布通知处理器校验 HTTPS 地址', async () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { now: clock.now });
  try {
    const handler = createExternalEventHandlers().find(item => item.eventType === 'content.published');
    assert.ok(handler);
    const messages: string[] = [];
    ingest(store, clock, {
      eventType: 'content.published',
      payload: { title: '新文章', url: 'https://example.com/post' },
    });
    const claim = store.claimNext(clock.now());
    assert.ok(claim);
    const outcome = await handler.handle(claim.event, {
      store,
      notify: async text => { messages.push(text); return { messageIds: ['1'] }; },
    });
    assert.equal(outcome.state, 'handled');
    assert.match(messages[0], /内容已发布/u);
    assert.match(messages[0], /https:\/\/example\.com\/post/u);

    ingest(store, clock, {
      eventType: 'content.published',
      payload: { title: '坏地址', url: 'http://example.com/post' },
    });
    const bad = store.claimNext(clock.now());
    assert.ok(bad);
    await assert.rejects(
      () => handler.handle(bad.event, { store, notify: async () => ({ messageIds: ['2'] }) }),
      (error: unknown) => error instanceof ExternalEventError && error.kind === 'permanent',
    );
  } finally {
    store.close();
  }
});

test('调度器按错误分类重试或转 unknown', async () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { now: clock.now });
  try {
    let attempts = 0;
    const handler: ExternalEventHandler = {
      name: 'flaky',
      eventType: 'application.submitted',
      retrySafe: true,
      async handle() {
        attempts += 1;
        if (attempts === 1) throw new ExternalEventError('temporary', 'retryable', 'network');
        if (attempts === 2) throw Error('unexpected');
        return { state: 'handled', summary: 'ok' };
      },
    };
    const dispatcher = new ExternalEventDispatcher({
      store,
      handlers: [handler],
      notify: async () => ({ messageIds: ['1'] }),
      now: clock.now,
      logger: () => {},
    });
    const event = ingest(store, clock, {
      payload: { applicationId: 'a-4', name: 'x', email: 'x@example.com', request: 'x' },
    }).event;

    await dispatcher.runOnce();
    assert.equal(store.getEvent(event.id)?.state, 'verified');
    assert.equal(store.getEvent(event.id)?.attempts, 1);
    assert.equal(dispatcher.status().retried, 1);

    clock.advance(1_001);
    await dispatcher.runOnce();
    assert.equal(store.getEvent(event.id)?.state, 'unknown');
    assert.equal(store.getEvent(event.id)?.attempts, 2);
    assert.equal(dispatcher.status().unknown, 1);
  } finally {
    store.close();
  }
});

test('确定性失败和未知事件类型不会被重试', async () => {
  const clock = makeClock();
  const store = new ExternalEventStore(':memory:', { now: clock.now });
  try {
    const handler: ExternalEventHandler = {
      name: 'bad-input',
      eventType: 'application.submitted',
      retrySafe: false,
      async handle() {
        throw new ExternalEventError('bad payload', 'permanent', 'invalid_payload');
      },
    };
    const dispatcher = new ExternalEventDispatcher({
      store,
      handlers: [handler],
      notify: async () => ({ messageIds: ['1'] }),
      now: clock.now,
      logger: () => {},
    });
    const event = ingest(store, clock, { payload: { applicationId: 'a-6' } }).event;
    await dispatcher.runOnce();
    assert.equal(store.getEvent(event.id)?.state, 'failed');
    assert.equal(store.getEvent(event.id)?.attempts, 1);

    const content = ingest(store, clock, { eventType: 'content.published', payload: { url: 'https://example.com' } }).event;
    await dispatcher.runOnce();
    assert.equal(store.getEvent(content.id)?.state, 'failed');
    assert.equal(store.getEvent(content.id)?.errorClass, 'unknown_event_type');
  } finally {
    store.close();
  }
});

test('签名覆盖来源、事件类型、幂等键和正文', () => {
  const secret = 's'.repeat(32);
  const input = {
    secret,
    timestamp: '1700000000',
    source: 'test',
    eventType: 'application.submitted',
    idempotencyKey: 'k',
    body: '{"a":1}',
  };
  const signature = signWebhookPayload(input);
  assert.equal(verifyWebhookSignature({ ...input, signature }), true);
  assert.equal(verifyWebhookSignature({ ...input, signature, body: '{"a":2}' }), false);
  assert.equal(verifyWebhookSignature({ ...input, signature, source: 'other' }), false);
  assert.equal(verifyWebhookSignature({ ...input, signature, eventType: 'content.published' }), false);
  assert.equal(verifyWebhookSignature({ ...input, signature, idempotencyKey: 'k2' }), false);
  assert.equal(verifyWebhookSignature({ ...input, signature: `sha256=${signature}` }), true);
});

interface SendOverrides {
  timestamp?: number;
  source?: string;
  type?: string;
  key?: string;
  body?: string;
  signature?: string;
}

test('签名 Webhook 验签、幂等、冲突和脱敏', async () => {
  const store = new ExternalEventStore(':memory:');
  const secret = 'test-secret-0123456789abcdef0123456789abcdef';
  const logs: string[] = [];
  const handle = await startWebhookIngress({
    store,
    secret,
    port: 0,
    allowedTypes: ['application.submitted', 'content.published'],
    logger: line => logs.push(line),
  });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      applicationId: 'a-5',
      name: '赵六',
      email: 'z@example.com',
      request: '咨询',
      token: 'should-redact',
    });
    const key = 'ingress-1';
    const send = (overrides: SendOverrides = {}) => {
      const actualTimestamp = overrides.timestamp ?? timestamp;
      const source = overrides.source ?? 'test';
      const eventType = overrides.type ?? 'application.submitted';
      const idempotencyKey = overrides.key ?? key;
      const payload = overrides.body ?? body;
      const signature = overrides.signature ?? signWebhookPayload({
        secret,
        timestamp: actualTimestamp,
        source,
        eventType,
        idempotencyKey,
        body: payload,
      });
      return fetch(`${base}/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-work-pi-timestamp': String(actualTimestamp),
          'x-work-pi-source': source,
          'x-work-pi-signature': signature,
          'x-work-pi-event': eventType,
          'idempotency-key': idempotencyKey,
        },
        body: payload,
      });
    };

    const first = await send();
    assert.equal(first.status, 202);
    const firstJson = await first.json() as { id: string };
    const duplicate = await send();
    assert.equal(duplicate.status, 200);
    const duplicateJson = await duplicate.json() as { id: string };
    assert.equal(duplicateJson.id, firstJson.id);

    const conflict = await send({ body: JSON.stringify({ applicationId: 'a-6' }) });
    assert.equal(conflict.status, 409);
    assert.equal((await send({ signature: '0'.repeat(64) })).status, 401);
    assert.equal((await send({ timestamp: timestamp - 1_000 })).status, 401);
    assert.equal((await send({ type: 'other.event' })).status, 400);

    const event = store.getEvent(firstJson.id);
    assert.ok(event);
    assert.deepEqual(event.payload, {
      applicationId: 'a-5',
      name: '赵六',
      email: 'z@example.com',
      request: '咨询',
      token: '[redacted]',
    });
    assert.equal(logs.some(line => line.includes(secret)), false);
    assert.equal(logs.some(line => line.includes('should-redact')), false);
    assert.ok(handle.status().accepted >= 1);
    assert.ok(handle.status().duplicates >= 1);
    assert.ok(handle.status().conflicts >= 1);
  } finally {
    await handle.close();
    store.close();
  }
});

test('Webhook 限流、来源白名单和正文上限', async () => {
  const store = new ExternalEventStore(':memory:');
  const secret = 'limit-secret-0123456789abcdef0123456789abcdef';
  const handle = await startWebhookIngress({
    store,
    secret,
    port: 0,
    allowedTypes: ['application.submitted'],
    allowedSources: ['allowed'],
    // 被拒绝的来源也会占用一个窗口；三次窗口正好容纳 forbidden + first + second。
    rateLimitPerMinute: 3,
    maxBodyBytes: 1_024,
    logger: () => {},
  });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const send = (source: string, key: string, body: string) => {
      const eventType = 'application.submitted';
      const signature = signWebhookPayload({ secret, timestamp, source, eventType, idempotencyKey: key, body });
      return fetch(`${base}/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-work-pi-timestamp': String(timestamp),
          'x-work-pi-source': source,
          'x-work-pi-signature': signature,
          'x-work-pi-event': eventType,
          'idempotency-key': key,
        },
        body,
      });
    };

    const validBody = JSON.stringify({ applicationId: 'a-7' });
    assert.equal((await send('other', 'forbidden', validBody)).status, 403);
    assert.equal((await send('allowed', 'first', validBody)).status, 202);
    assert.equal((await send('allowed', 'second', validBody)).status, 202);
    const limited = await send('allowed', 'third', validBody);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');

    // 限流窗口是 60 秒；换一个实例验证正文上限，避免等待。
    await handle.close();
    const second = await startWebhookIngress({
      store,
      secret,
      port: 0,
      allowedTypes: ['application.submitted'],
      rateLimitPerMinute: 100,
      maxBodyBytes: 1_024,
      logger: () => {},
    });
    try {
      const large = JSON.stringify({ applicationId: 'a-8', padding: 'x'.repeat(2_048) });
      const response = await fetch(`http://127.0.0.1:${second.port}/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-work-pi-timestamp': String(timestamp),
          'x-work-pi-source': 'allowed',
          'x-work-pi-signature': signWebhookPayload({
            secret,
            timestamp,
            source: 'allowed',
            eventType: 'application.submitted',
            idempotencyKey: 'large',
            body: large,
          }),
          'x-work-pi-event': 'application.submitted',
          'idempotency-key': 'large',
        },
        body: large,
      });
      assert.equal(response.status, 413);
    } finally {
      await second.close();
    }
  } finally {
    await handle.close().catch(() => {});
    store.close();
  }
});

test('Webhook 默认拒绝非回环地址', async () => {
  const store = new ExternalEventStore(':memory:');
  try {
    await assert.rejects(
      () => startWebhookIngress({
        store,
        secret: 'x'.repeat(32),
        host: '0.0.0.0',
        port: 0,
        allowedTypes: ['application.submitted'],
        logger: () => {},
      }),
      /非回环地址/u,
    );
  } finally {
    store.close();
  }
});

test('Telegram 申请批准持久入队 Relay、重开恢复与内部回合工具门禁', () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-pi-app-approval-relay-'));
  const eventsPath = join(dir, 'events.db');
  const relayPath = join(dir, 'relay.db');
  const clock = makeClock();
  let store = new ExternalEventStore(eventsPath, { now: clock.now });
  const inbox = new RelayInbox(relayPath, { now: clock.now });
  try {
    // 1. 邮箱联系方式 + queueApprovalRelay=true：先落 pending，重开库后仍能幂等补入 Relay。
    const emailEvent = ingest(store, clock, {
      payload: { applicationId: 'app-email', name: '李四', email: 'lisi@example.com', request: '技术交流申请' },
      key: 'app-email-1',
    });
    const emailSub = store.submitApplication({
      eventId: emailEvent.event.id,
      source: 'test',
      externalId: 'app-email',
      name: '李四',
      contact: 'lisi@example.com',
      request: '技术交流申请',
    });
    const approved = store.decideApplication(emailSub.application.id, 'approved', {
      evidence: '用户通过 Telegram 命令作出决定：/application approve',
      reason: '下周三可约',
      decidedBy: 'telegram-command',
      queueApprovalRelay: true,
    });
    assert.equal(approved.relayState, 'pending');
    assert.equal(approved.relayEventId, null);

    // 模拟在 flushApprovalRelays 前进程重启
    store.close();
    store = new ExternalEventStore(eventsPath, { now: clock.now });
    assert.equal(store.flushApprovalRelays(draft => inbox.enqueue(draft)), 1);
    assert.equal(store.flushApprovalRelays(draft => inbox.enqueue(draft)), 0);

    const queued = store.getApplication(approved.id);
    assert.ok(queued);
    assert.equal(queued.relayState, 'queued');
    assert.ok(queued.relayEventId);

    const pendingEvents = inbox.listPending(5);
    assert.equal(pendingEvents.length, 1);
    const relayEvent = pendingEvents[0]!;
    assert.equal(relayEvent.subject, applicationApprovedSubject(approved.id));
    assert.equal(applicationApprovedId(relayEvent.subject), approved.id);
    assert.equal(applicationApprovalValid(relayEvent, queued), true);
    assert.equal(applicationApprovalValid({ ...relayEvent, revision: '2020-01-01T00:00:00.000Z' }, queued), false);

    // 2. 手机号联系方式、拒绝决定或对话内决定均不触发后台唤醒。
    const phoneEvent = ingest(store, clock, {
      payload: { applicationId: 'app-phone', name: '王五', phone: '13800138000', request: '电话沟通' },
      key: 'app-phone-1',
    });
    const phoneSub = store.submitApplication({
      eventId: phoneEvent.event.id,
      source: 'test',
      externalId: 'app-phone',
      name: '王五',
      contact: '13800138000',
      request: '电话沟通',
    });
    const phoneApproved = store.decideApplication(phoneSub.application.id, 'approved', {
      evidence: '/application approve',
      decidedBy: 'telegram-command',
      queueApprovalRelay: true,
    });
    assert.equal(phoneApproved.relayState, 'none');
    assert.equal(store.flushApprovalRelays(draft => inbox.enqueue(draft)), 0);

    // 3. 工具门禁与渲染契约：允许草稿与通知工具，硬性阻断 mail_send / bash / 写文件 / 建目标。
    assert.equal(applicationApprovalToolAllowed('application_get'), true);
    assert.equal(applicationApprovalToolAllowed('mail_draft_create'), true);
    assert.equal(applicationApprovalToolAllowed('send_to_user'), true);
    assert.equal(applicationApprovalToolAllowed('task_event_finish'), true);
    assert.equal(applicationApprovalToolAllowed('mail_send'), false);
    assert.equal(applicationApprovalToolAllowed('bash'), false);
    assert.equal(applicationApprovalToolAllowed('write'), false);
    assert.equal(applicationApprovalToolAllowed('delivery_goal_create'), false);

    const goalId = applicationDraftGoal(approved.id);
    assert.equal(applicationGoalId(goalId), approved.id);
    assert.equal(applicationGoalId('ordinary-goal-id'), undefined);
    const rendered = renderApplicationApproval(relayEvent, queued);
    assert.match(rendered, new RegExp(goalId));
    assert.match(rendered, /禁止调用 mail_send/);
    assert.match(rendered, /\/mailapprove/);
  } finally {
    inbox.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
