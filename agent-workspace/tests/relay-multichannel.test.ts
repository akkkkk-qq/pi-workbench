import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RelayInbox } from '../src/relay-inbox.ts';
import { registerRelay } from '../src/relay.ts';
import {
  ACTIVE_TURN_ORIGIN_KEY,
  BRIDGE_SILENCE_KEY,
  CONTROL_MESSAGE_KEY,
  CONTROL_PORT_KEY,
  CORE_HANDSHAKE_KEY,
  RELAY_AUTHORITIES_KEY,
  RELAY_OWNER_KEY,
  getActiveTurnOrigin,
  registerBridgeSilence,
  registerRelayAuthority,
  setActiveTurnOrigin,
  type RelayChannelAuthority,
} from '../src/internal-control.ts';

function snapshotGlobals() {
  const g = globalThis as unknown as Record<symbol, any>;
  const saved = {
    handshake: g[CORE_HANDSHAKE_KEY],
    owner: g[RELAY_OWNER_KEY],
    authorities: g[RELAY_AUTHORITIES_KEY],
    silence: g[BRIDGE_SILENCE_KEY],
    origin: g[ACTIVE_TURN_ORIGIN_KEY],
  };
  delete g[RELAY_AUTHORITIES_KEY];
  delete g[BRIDGE_SILENCE_KEY];
  delete g[ACTIVE_TURN_ORIGIN_KEY];
  return () => {
    g[CORE_HANDSHAKE_KEY] = saved.handshake;
    g[RELAY_OWNER_KEY] = saved.owner;
    g[RELAY_AUTHORITIES_KEY] = saved.authorities;
    g[BRIDGE_SILENCE_KEY] = saved.silence;
    g[ACTIVE_TURN_ORIGIN_KEY] = saved.origin;
  };
}

test('RelayInbox migrates legacy SQLite table losslessly and supports SQL-level channel filtering + expireBySubject', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrate-'));
  const dbPath = join(dir, 'relay.db');
  try {
    // 先构造不带 origin_channel / origin_target_json 的老版本表与存量记录。
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(
      "CREATE TABLE relay_inbox (" +
      "id TEXT PRIMARY KEY, kind TEXT NOT NULL, subject TEXT NOT NULL, run_id TEXT NOT NULL DEFAULT ''," +
      "revision TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'pending', token TEXT," +
      "lease_until INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, generation TEXT," +
      "owner_json TEXT, attempts INTEGER NOT NULL DEFAULT 0, consumed_json TEXT, disposition_json TEXT," +
      "attention TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      "INSERT INTO relay_inbox(id,kind,subject,run_id,revision,state,created_at,updated_at) " +
      "VALUES('legacy-1','result','goal:old','r1','v1','pending',100,100);",
    );
    legacy.close();

    let now = 1_000;
    const inbox = new RelayInbox(dbPath, { now: () => now });
    try {
      const migrated = inbox.get('legacy-1');
      assert.equal(migrated?.originChannel, 'telegram', '老库记录无损迁移后默认归属 telegram');
      assert.equal(migrated?.originTarget, undefined);

      // 写入 65 条同 subject 事件验证 expireBySubject 不会像 recent(50) 那样漏清旧记录。
      const ids: string[] = [];
      for (let i = 0; i < 65; i += 1) {
        now += 10;
        ids.push(inbox.enqueue({
          kind: 'result',
          subject: 'simple-review:t-many',
          runId: '1',
          revision: `rev-${i}`,
          originChannel: i % 2 === 0 ? 'feishu' : 'telegram',
          ...(i % 2 === 0 ? { originTarget: { chatId: 'oc_1', rootMessageId: `om_${i}` } } : {}),
        }));
      }
      // 空渠道集合不能报错，也不能返回任何事件。
      assert.deepEqual(inbox.listPendingForChannels([], 5), []);
      const feishuPending = inbox.listPendingForChannels(['feishu'], 5);
      assert.equal(feishuPending.length, 5);
      assert.ok(feishuPending.every((e) => e.originChannel === 'feishu' && e.originTarget?.chatId === 'oc_1'));

      const expiredCount = inbox.expireBySubject('simple-review:t-many', '任务已验收收口');
      assert.equal(expiredCount, 65, '超过 50 条的旧事件也必须一次性全部失效');
      assert.equal(inbox.get(ids[0]!)?.state, 'expired');
      assert.equal(inbox.get(ids[64]!)?.state, 'expired');
      assert.equal(inbox.get('legacy-1')?.state, 'pending', '其他 subject 不受影响');
    } finally {
      inbox.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0: offline Telegram with 20 queued events never HOL-blocks active Feishu relay and burns zero Telegram attempts', async () => {
  const restore = snapshotGlobals();
  const g = globalThis as unknown as Record<symbol, any>;
  let now = 10_000;
  let telegramOnline = false;
  let leaf = 'leaf-0';
  const submitted: Array<{ content: any }> = [];
  const inbox = new RelayInbox(':memory:', { now: () => now, maxAttempts: 4 });
  const unregSilence = registerBridgeSilence('feishu', { loaded: true, silent: true });
  const unregFeishu = registerRelayAuthority('feishu', () => ({
    channel: 'feishu', pid: process.pid, profile: 'default', sessionId: 's-1',
    generation: 'fs-gen', epoch: 1, leafId: leaf, targetKey: 'oc_chat:om_root', idle: true,
  }));
  g[CORE_HANDSHAKE_KEY] = { session: true, agent: true, loop: true }; // 刻意不设 bridge: true，验证无 Telegram 补丁握手也可运行飞书 Relay
  g[RELAY_OWNER_KEY] = () => (telegramOnline
    ? { pid: process.pid, profile: 'default', sessionId: 's-1', generation: 'tg-gen', epoch: 1, leafId: leaf, target: { chatId: 42 }, idle: true }
    : undefined);

  const relay = registerRelay({
    pi: {
      on: () => () => {},
      registerTool: () => {},
      sendMessage: () => {},
      sendUserMessage: (content: any) => { submitted.push({ content }); },
      appendEntry: () => { leaf = `leaf-${submitted.length + 1}`; },
    } as any,
    inbox,
    generation: 'relay-gen-1',
    quietMs: 0,
    now: () => now,
    isStillValid: () => true,
    render: (ev) => `[${ev.originChannel}] ${ev.subject}`,
  });

  try {
    const tgIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      now += 10;
      tgIds.push(inbox.enqueue({ kind: 'result', subject: `simple-review:tg-${i}`, runId: '1', revision: 'v1', originChannel: 'telegram' }));
    }
    now += 10;
    const fsId = inbox.enqueue({
      kind: 'result',
      subject: 'simple-review:fs-1',
      runId: '1',
      revision: 'v1',
      originChannel: 'feishu',
      originTarget: { chatId: 'oc_chat', rootMessageId: 'om_root' },
    });

    relay.poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's-1' });
    await relay.poller.tick();

    assert.equal(submitted.length, 1, '飞书事件应立刻绕过离线 Telegram 队列完成注入');
    const cap = g[CONTROL_PORT_KEY].take(submitted[0]!.content);
    assert.ok(cap);
    assert.equal(cap.eventId, fsId);
    assert.equal(cap.check(), true);
    assert.equal(inbox.get(fsId)?.state, 'consumed');

    // 全部 20 条离线 Telegram 事件保持 pending 且 attempts=0，绝不提前消耗重试或停放。
    for (const id of tgIds) {
      const ev = inbox.get(id)!;
      assert.equal(ev.state, 'pending');
      assert.equal(ev.attempts, 0);
    }

    // Telegram 恢复在线后，排在最前的 Telegram 事件自动恢复消费。
    relay.poller.onAgentSettled();
    telegramOnline = true;
    await relay.poller.tick();
    assert.equal(submitted.length, 2);
    const tgCap = g[CONTROL_PORT_KEY].take(submitted[1]!.content);
    assert.equal(tgCap.eventId, tgIds[0]);
  } finally {
    relay.dispose();
    unregFeishu();
    unregSilence();
    inbox.close();
    restore();
  }
});

test('P1: Feishu relay backs off when online Telegram channel is busy and succeeds once Telegram turns idle', async () => {
  const restore = snapshotGlobals();
  const g = globalThis as unknown as Record<symbol, any>;
  let now = 50_000;
  let tgIdle = false;
  const submitted: any[] = [];
  const inbox = new RelayInbox(':memory:', { now: () => now, maxAttempts: 4 });
  const unregSilence = registerBridgeSilence('feishu', { loaded: true, silent: true });
  const unregFeishu = registerRelayAuthority('feishu', () => ({
    channel: 'feishu', pid: process.pid, profile: 'default', sessionId: 's-1',
    generation: 'fs-gen', epoch: 1, leafId: 'leaf-a', targetKey: 'oc_1', idle: true,
  }));
  g[CORE_HANDSHAKE_KEY] = { session: true, agent: true, loop: true, bridge: true };
  g[RELAY_OWNER_KEY] = () => ({
    pid: process.pid, profile: 'default', sessionId: 's-1', generation: 'tg-gen',
    epoch: 1, leafId: 'leaf-a', target: { chatId: 42 }, idle: tgIdle,
  });

  const relay = registerRelay({
    pi: {
      on: () => () => {},
      registerTool: () => {},
      sendMessage: () => {},
      sendUserMessage: (content: any) => { submitted.push(content); },
      appendEntry: () => {},
    } as any,
    inbox,
    generation: 'g',
    quietMs: 0,
    now: () => now,
    ownerUnavailableBackoffMs: 5_000,
    isStillValid: () => true,
    render: () => 'review',
  });

  try {
    const fsId = inbox.enqueue({ kind: 'result', subject: 'simple-review:fs-busy', originChannel: 'feishu' });
    relay.poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's-1' });
    await relay.poller.tick();
    assert.equal(submitted.length, 0, 'Telegram 在线且忙碌时飞书 Relay 必须退避不插队');
    assert.equal(inbox.get(fsId)?.state, 'pending');
    assert.equal(inbox.get(fsId)?.attempts, 1);

    tgIdle = true;
    now += 5_000;
    await relay.poller.tick();
    assert.equal(submitted.length, 1, 'Telegram 空闲且退避到期后飞书事件正常注入');
    assert.equal(inbox.get(fsId)?.state, 'enqueued');
  } finally {
    relay.dispose();
    unregFeishu();
    unregSilence();
    inbox.close();
    restore();
  }
});

test('P1: ACTIVE_TURN_ORIGIN binds strictly to Relay event origin, overrides stale foreground origin, and clears on settle', async () => {
  const restore = snapshotGlobals();
  const g = globalThis as unknown as Record<symbol, any>;
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const unbound: string[] = [];
  let submittedContent: any;
  let leaf = 'l0';
  const inbox = new RelayInbox(':memory:');
  const unregSilence = registerBridgeSilence('feishu', { loaded: true, silent: true });
  const unregFeishu = registerRelayAuthority('feishu', (): RelayChannelAuthority => ({
    channel: 'feishu', pid: process.pid, profile: 'default', sessionId: 's-1',
    generation: 'fs-gen', epoch: 1, leafId: leaf, targetKey: 'oc_1', idle: true,
  }));
  g[CORE_HANDSHAKE_KEY] = { session: true, agent: true, loop: true, bridge: true };
  g[RELAY_OWNER_KEY] = () => ({
    pid: process.pid, profile: 'default', sessionId: 's-1', generation: 'tg-gen',
    epoch: 1, leafId: leaf, target: { chatId: 42 }, idle: true,
  });

  const relay = registerRelay({
    pi: {
      on(name: string, fn: (...args: any[]) => any) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
        return () => {
          unbound.push(name);
          handlers.set(name, (handlers.get(name) ?? []).filter((item) => item !== fn));
        };
      },
      registerTool: () => {},
      sendMessage: () => {},
      sendUserMessage: (content: any) => { submittedContent = content; },
      appendEntry: () => { leaf = 'l1'; },
    } as any,
    inbox,
    generation: 'g',
    quietMs: 0,
    isStillValid: () => true,
    render: () => 'review',
  });

  const ctx = { sessionManager: { getSessionId: () => 's-1' }, ui: { setStatus() {} }, abort() {} };
  const emit = (name: string, event: any = {}) => (handlers.get(name) ?? []).forEach((fn) => fn(event, ctx));

  try {
    // 模拟上一轮飞书前台对话留下的陈旧来源。
    setActiveTurnOrigin('s-1', { channel: 'feishu', target: { chatId: 'oc_stale' } });

    const tgId = inbox.enqueue({
      kind: 'result',
      subject: 'simple-review:tg-origin',
      originChannel: 'telegram',
      originTarget: { chatId: 42 },
    });
    relay.poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's-1' });
    await relay.poller.tick();
    const cap = g[CONTROL_PORT_KEY].take(submittedContent);
    assert.equal(cap.check(), true);
    assert.deepEqual(getActiveTurnOrigin('s-1'), { channel: 'telegram', target: { chatId: 42 } }, '准入时必须立即绑定到事件源渠道');

    const msg: any = { role: 'user' };
    Object.defineProperty(msg, CONTROL_MESSAGE_KEY, { value: cap });
    g[CONTROL_PORT_KEY].observe({ type: 'message_start', message: msg }, 's-1');
    emit('message_start', { message: msg });
    assert.deepEqual(getActiveTurnOrigin('s-1'), { channel: 'telegram', target: { chatId: 42 } });

    emit('agent_end', { messages: [] });
    assert.equal(getActiveTurnOrigin('s-1'), undefined, '回合结束后必须清空来源，绝不回退陈旧飞书来源');
    emit('agent_settled', { aborted: false });
    assert.throws(() => relay.poller.activeOwner(tgId), 'agent_settled 后必须清空活跃 Relay 控制态');
    assert.doesNotThrow(() => relay.poller.validateControlTurn(), 'agent_settled 后 controlTurn 归 false');
  } finally {
    relay.dispose();
    unregFeishu();
    unregSilence();
    inbox.close();
    restore();
  }

  // 验证 dispose 解绑了全部 7 个 pi.on 监听器，防止重载泄漏。
  assert.deepEqual(
    [...unbound].sort(),
    ['agent_end', 'agent_settled', 'input', 'message_start', 'session_shutdown', 'session_tree', 'tool_call'],
  );
  for (const [, list] of handlers) {
    assert.equal(list.length, 0, 'dispose 后不应残留任何事件监听器');
  }
});

test('P1: preemptForUserInput revokes pending/active relay turn and enforces quiet window', async () => {
  const restore = snapshotGlobals();
  const g = globalThis as unknown as Record<symbol, any>;
  let now = 20_000;
  let sends = 0;
  const inbox = new RelayInbox(':memory:', { now: () => now });
  const unregSilence = registerBridgeSilence('feishu', { loaded: true, silent: true });
  const unregFeishu = registerRelayAuthority('feishu', () => ({
    channel: 'feishu', pid: process.pid, profile: 'default', sessionId: 's-1',
    generation: 'fs-gen', epoch: 1, leafId: 'l0', targetKey: 'oc_1', idle: true,
  }));
  g[CORE_HANDSHAKE_KEY] = { session: true, agent: true, loop: true };

  const relay = registerRelay({
    pi: {
      on: () => () => {},
      registerTool: () => {},
      sendMessage: () => {},
      sendUserMessage: () => { sends += 1; },
      appendEntry: () => {},
    } as any,
    inbox,
    generation: 'g',
    quietMs: 2_000,
    now: () => now,
    isStillValid: () => true,
    render: () => 'work',
  });

  try {
    const first = inbox.enqueue({ kind: 'result', subject: 's1', originChannel: 'feishu' });
    relay.poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's-1' });
    await relay.poller.tick();
    assert.equal(sends, 1);

    // 飞书入站或 /abort 显式抢占：撤销未消费注入并进入用户输入静默窗口。
    relay.preemptForUserInput();
    assert.equal(inbox.get(first)?.state, 'needs_attention');

    const second = inbox.enqueue({ kind: 'result', subject: 's2', originChannel: 'feishu' });
    await relay.poller.tick();
    assert.equal(sends, 1, '静默窗口内不得注入新事件');
    assert.equal(inbox.get(second)?.state, 'pending');

    now += 2_000;
    await relay.poller.tick();
    assert.equal(sends, 2, '静默窗口结束后恢复注入');
  } finally {
    relay.dispose();
    unregFeishu();
    unregSilence();
    inbox.close();
    restore();
  }
});
