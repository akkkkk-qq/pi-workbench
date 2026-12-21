import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVE_TURN_ORIGIN_KEY,
  BRIDGE_SILENCE_KEY,
  CONTROL_MESSAGE_KEY,
  CORE_HANDSHAKE_KEY,
  EXTERNAL_INPUT_KEY,
  FOREIGN_CHANNEL_KEY,
  RELAY_AUTHORITIES_KEY,
  RELAY_OWNER_KEY,
  allLoadedBridgesSilent,
  coreControlReady,
  currentRelayAuthority,
  getActiveTurnOrigin,
  getForeignChannelPort,
  installForeignChannelPort,
  installInternalControlPort,
  listReadyRelayChannels,
  registerBridgeSilence,
  registerRelayAuthority,
  relayControlReady,
  runtimeControlReady,
  sameRelayAuthority,
  sameRelayOwner,
  setActiveTurnOrigin,
  type ForeignTurnTicket,
} from '../src/internal-control.ts';
import {RelayInbox} from '../src/relay-inbox.ts';
import {RelayPoller} from '../src/relay.ts';

test('only the exact issued object can carry an internal capability', () => {
  const installed = installInternalControlPort();
  try {
    const content = [{type: 'text', text: 'control'}];
    const capability = {eventId: 'e', sessionId: 's', generation: 'g', token: {}, check: () => true};
    installed.port.issue(content, capability);
    assert.equal(installed.port.take([...content]), undefined, 'a copied object has no authority');
    assert.equal(installed.port.take(content), capability);
    assert.equal(installed.port.take(content), undefined, 'the capability is single-use');
  } finally { installed.dispose(); }
});

test('route ownership changes invalidate an issued control capability', () => {
  const owner = {pid: 1, profile: 'main', sessionId: 's', generation: 'g', epoch: 2,
    leafId: 'leaf-a', target: {chatId: 10, threadId: 20}, idle: true};
  assert.equal(sameRelayOwner(owner, {...owner}), true);
  assert.equal(sameRelayOwner(owner, {...owner, leafId: 'leaf-b'}), false);
  assert.equal(sameRelayOwner(owner, {...owner, target: {chatId: 10, threadId: 21}}), false);
  assert.equal(sameRelayOwner(owner, {...owner, generation: 'replacement'}), false);
});

test('core admission establishes a control turn without being cleared as ordinary user input', async () => {
  const inbox = new RelayInbox(':memory:');
  let issued: {content: object; capability: any} | undefined;
  const poller = new RelayPoller({inbox, generation: 'g', quietMs: 0,
    sendMessage: () => {}, sendInternal: (content, capability) => {issued = {content, capability};},
    appendEntry: () => {}, isStillValid: () => true, render: () => 'work'});
  try {
    const id = inbox.enqueue({kind: 'result', subject: 'task'});
    poller.attach({isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's'});
    await poller.tick();
    assert.ok(issued);
    assert.equal(issued!.capability.check(), true, 'core admits and consumes before model execution');
    poller.onCoreControlStart();
    assert.doesNotThrow(() => poller.validateControlTurn());
    assert.equal(inbox.get(id)?.state, 'consumed');
  } finally {poller.detach(); inbox.close();}
});

test('internal scope is bound to the admitted message and a real user message clears it', () => {
  const installed = installInternalControlPort();
  try {
    const capability = {eventId: 'e', sessionId: 's', generation: 'g', token: {}, check: () => true};
    const user: any = {role: 'user'};
    Object.defineProperty(user, CONTROL_MESSAGE_KEY, {value: capability});
    installed.port.issue({}, capability); // registers the unforgeable token
    installed.port.observe({type: 'message_start', message: user}, 's');
    assert.equal(installed.port.internal('s'), true);
    const assistant = {role: 'assistant'};
    installed.port.observe({type: 'message_start', message: assistant}, 's');
    assert.equal(installed.port.isInternalMessage(assistant), true);
    const external: any = {role: 'user'};
    Object.defineProperty(external, EXTERNAL_INPUT_KEY, {value: true});
    installed.port.observe({type: 'message_start', message: external}, 's');
    assert.equal(installed.port.internal('s'), false);
  } finally { installed.dispose(); }
});

test('ForeignChannelPort enforces single-use ticket, deterministic lifecycle and settled channel tracking', () => {
  const installed = installForeignChannelPort();
  try {
    assert.equal(getForeignChannelPort(), installed.port);
    const events: string[] = [];
    const content = [{type: 'text', text: 'feishu-turn'}];
    const ticket: ForeignTurnTicket = {
      channel: 'feishu',
      sessionId: 's-1',
      target: {chatId: 'oc_1', rootMessageId: 'om_root', openId: 'ou_owner'},
      onStart: () => events.push('start'),
      onFail: () => events.push('fail'),
      onSettled: () => events.push('settled'),
    };
    installed.port.issue(content, ticket);
    assert.equal(installed.port.take([...content]), undefined, '复制对象不能伪造外来回合凭据');
    const taken = installed.port.take(content);
    assert.equal(taken, ticket);
    assert.equal(installed.port.take(content), undefined, '凭据只能提取一次');

    installed.port.activate('s-1', ticket);
    assert.equal(installed.port.isActive('s-1'), true);
    assert.equal(installed.port.isActive(), true);
    assert.equal(installed.port.active('s-1'), ticket);
    assert.deepEqual(getActiveTurnOrigin('s-1'), {
      channel: 'feishu',
      target: {chatId: 'oc_1', rootMessageId: 'om_root', openId: 'ou_owner'},
    });

    // 未激活的其他票据提前失败不能误清当前活跃回合。
    const abortedEvents: string[] = [];
    const earlyFailTicket: ForeignTurnTicket = {
      channel: 'feishu',
      sessionId: 's-1',
      target: {chatId: 'oc_2'},
      onFail: () => abortedEvents.push('early-fail'),
    };
    installed.port.finish('s-1', earlyFailTicket, new Error('preflight-rejected'));
    assert.deepEqual(abortedEvents, ['early-fail']);
    assert.equal(installed.port.isActive('s-1'), true, '早退票据不得清掉另一活跃回合');

    installed.port.finish('s-1');
    installed.port.finish('s-1', ticket); // 重复回收应幂等
    assert.equal(installed.port.isActive('s-1'), false);
    assert.equal(installed.port.lastSettledChannel('s-1'), 'feishu');
    assert.equal(installed.port.lastSettledChannel(), 'feishu');
    assert.deepEqual(events, ['start', 'settled']);

    installed.port.markSettled('s-1', 'telegram');
    assert.equal(installed.port.lastSettledChannel('s-1'), 'telegram');
  } finally {
    installed.dispose();
    assert.equal((globalThis as any)[FOREIGN_CHANNEL_KEY], undefined);
  }
});

test('relayControlReady supports Feishu-only core mode while enforcing bridge silence and legacy compatibility', () => {
  const g = globalThis as unknown as Record<symbol, any>;
  const prevHandshake = g[CORE_HANDSHAKE_KEY];
  const prevAuthorities = g[RELAY_AUTHORITIES_KEY];
  const prevSilence = g[BRIDGE_SILENCE_KEY];
  const prevOwner = g[RELAY_OWNER_KEY];
  delete g[RELAY_AUTHORITIES_KEY];
  delete g[BRIDGE_SILENCE_KEY];
  delete g[RELAY_OWNER_KEY];
  const cleanups: Array<() => void> = [];
  try {
    g[CORE_HANDSHAKE_KEY] = {session: true, agent: true, loop: true};
    assert.equal(coreControlReady(), true);
    assert.equal(runtimeControlReady(), false);
    assert.equal(relayControlReady(), false, '无非 Telegram 权威且无 bridge 握手时不可激活');

    // 旧版 4 项握手继续 100% 兼容。
    g[CORE_HANDSHAKE_KEY] = {session: true, agent: true, loop: true, bridge: true};
    assert.equal(runtimeControlReady(), true);
    assert.equal(relayControlReady(), true);

    // 任意已加载外部桥接未声明静默时，即使 bridge=true 也必须拒绝激活 Relay。
    const unregLoud = registerBridgeSilence('feishu', {loaded: true, silent: false});
    assert.equal(allLoadedBridgesSilent(), false);
    assert.equal(relayControlReady(), false);
    const unregSilent = registerBridgeSilence('feishu', {loaded: true, silent: true});
    cleanups.push(unregSilent);
    unregLoud(); // 旧注册注销不得误删新注册
    assert.equal(allLoadedBridgesSilent(), true);

    // 仅核心 3 项 + 飞书权威 + 静默保护即可激活 Relay，不再强绑 Telegram bridge。
    g[CORE_HANDSHAKE_KEY] = {session: true, agent: true, loop: true};
    const unregFeishu = registerRelayAuthority('feishu', () => ({
      channel: 'feishu', pid: process.pid, profile: 'default', sessionId: 's-1',
      generation: 'fs-1', epoch: 1, targetKey: 'oc_1', idle: true,
    }));
    cleanups.push(unregFeishu);
    assert.equal(relayControlReady(), true);
    assert.equal(runtimeControlReady(), false, 'runtimeControlReady 保持原语义不变');
  } finally {
    for (const stop of cleanups.reverse()) stop();
    g[CORE_HANDSHAKE_KEY] = prevHandshake;
    g[RELAY_AUTHORITIES_KEY] = prevAuthorities;
    g[BRIDGE_SILENCE_KEY] = prevSilence;
    g[RELAY_OWNER_KEY] = prevOwner;
  }
});

test('currentRelayAuthority falls back to RELAY_OWNER_KEY for telegram and listReadyRelayChannels filters by session/idle', () => {
  const g = globalThis as unknown as Record<symbol, any>;
  const prevOwner = g[RELAY_OWNER_KEY];
  const prevAuthorities = g[RELAY_AUTHORITIES_KEY];
  const prevOrigins = g[ACTIVE_TURN_ORIGIN_KEY];
  delete g[RELAY_AUTHORITIES_KEY];
  delete g[ACTIVE_TURN_ORIGIN_KEY];
  let tgIdle = true;
  let fsIdle = true;
  const unregFeishu = registerRelayAuthority('feishu', () => ({
    channel: 'feishu', pid: process.pid, profile: 'default', sessionId: 's-1',
    generation: 'fs-gen', epoch: 2, leafId: 'leaf-a', targetKey: 'oc_chat', idle: fsIdle,
  }));
  try {
    g[RELAY_OWNER_KEY] = () => ({
      pid: process.pid, profile: 'default', sessionId: 's-1', generation: 'tg-gen',
      epoch: 1, leafId: 'leaf-1', target: {chatId: 42, threadId: 7}, idle: tgIdle,
    });
    const tgAuth = currentRelayAuthority('telegram')!;
    assert.equal(tgAuth.channel, 'telegram');
    assert.equal(tgAuth.targetKey, '42:7');
    assert.equal(sameRelayAuthority(tgAuth, {...tgAuth, leafId: 'leaf-2'}), false);
    assert.equal(sameRelayAuthority(tgAuth, {...tgAuth, leafId: 'leaf-2'}, {ignoreLeaf: true}), true);
    assert.deepEqual(listReadyRelayChannels('s-1').sort(), ['feishu', 'telegram']);
    assert.deepEqual(listReadyRelayChannels('other-session'), []);

    tgIdle = false;
    assert.deepEqual(listReadyRelayChannels('s-1'), ['feishu']);
    fsIdle = false;
    assert.deepEqual(listReadyRelayChannels('s-1'), []);

    setActiveTurnOrigin('s-1', {channel: 'feishu', target: {chatId: 'oc_chat', rootMessageId: 'om_1'}});
    assert.deepEqual(getActiveTurnOrigin('s-1'), {channel: 'feishu', target: {chatId: 'oc_chat', rootMessageId: 'om_1'}});
    setActiveTurnOrigin('s-1', undefined);
    assert.equal(getActiveTurnOrigin('s-1'), undefined);
  } finally {
    unregFeishu();
    g[RELAY_OWNER_KEY] = prevOwner;
    g[RELAY_AUTHORITIES_KEY] = prevAuthorities;
    g[ACTIVE_TURN_ORIGIN_KEY] = prevOrigins;
  }
});

test('BRIDGE_SILENCE_KEY interoperates with pi-telegram plain-object writes, spread reloads, Map fixtures, and blocks unsilenced bridges', () => {
  const g = globalThis as unknown as Record<symbol, any>;
  const prevHandshake = g[CORE_HANDSHAKE_KEY];
  const prevSilence = g[BRIDGE_SILENCE_KEY];
  const prevAuthorities = g[RELAY_AUTHORITIES_KEY];
  delete g[BRIDGE_SILENCE_KEY];
  delete g[RELAY_AUTHORITIES_KEY];
  let unregFeishu: (() => void) | undefined;
  let unregFoo: (() => void) | undefined;
  try {
    g[CORE_HANDSHAKE_KEY] = {session: true, agent: true, loop: true, bridge: true};
    // 1) 模拟 pi-telegram 先于 agent-workspace 加载并按 plain object 写入声明。
    g[BRIDGE_SILENCE_KEY] = {telegram: {loaded: true, silent: true}};
    // 2) agent-workspace 调用 registerBridgeSilence 原地复用 plain object，不得覆盖既有 telegram 声明。
    unregFeishu = registerBridgeSilence('feishu', {loaded: true, silent: true});
    assert.deepEqual(g[BRIDGE_SILENCE_KEY].telegram, {loaded: true, silent: true});
    assert.deepEqual(g[BRIDGE_SILENCE_KEY].feishu, {loaded: true, silent: true});
    assert.equal(allLoadedBridgesSilent(), true);
    assert.equal(relayControlReady(), true);

    // 3) 模拟 pi-telegram 热重载执行对象展开 `{ ...globalThis[BRIDGE_SILENCE_KEY], telegram: ... }`，feishu 声明完整保留。
    g[BRIDGE_SILENCE_KEY] = {...g[BRIDGE_SILENCE_KEY], telegram: {loaded: true, silent: true}};
    assert.deepEqual(g[BRIDGE_SILENCE_KEY].feishu, {loaded: true, silent: true});
    assert.equal(allLoadedBridgesSilent(), true);

    // 4) 任意未静默外部桥接（plain object 写入或通过 API 注册）都必须拦截 relayControlReady()。
    g[BRIDGE_SILENCE_KEY] = {...g[BRIDGE_SILENCE_KEY], foo: {loaded: true, silent: false}};
    assert.equal(allLoadedBridgesSilent(), false);
    assert.equal(relayControlReady(), false);

    // 清除 foo 后恢复；且即使经过对象展开，feishu 的 disposer 仍能精准清理新对象上的 feishu 项。
    delete g[BRIDGE_SILENCE_KEY].foo;
    assert.equal(allLoadedBridgesSilent(), true);
    assert.equal(relayControlReady(), true);
    unregFeishu();
    unregFeishu = undefined;
    assert.equal('feishu' in g[BRIDGE_SILENCE_KEY], false);
    assert.deepEqual(g[BRIDGE_SILENCE_KEY].telegram, {loaded: true, silent: true});

    // 5) 兼容外部单测直接写入 Map 结构读取与无损迁移。
    g[BRIDGE_SILENCE_KEY] = new Map([['legacy', {loaded: true, silent: false}]]);
    assert.equal(allLoadedBridgesSilent(), false);
    assert.equal(relayControlReady(), false);
    unregFoo = registerBridgeSilence('feishu', {loaded: true, silent: true});
    assert.equal(g[BRIDGE_SILENCE_KEY] instanceof Map, false);
    assert.deepEqual(g[BRIDGE_SILENCE_KEY].legacy, {loaded: true, silent: false});
    assert.equal(allLoadedBridgesSilent(), false);
  } finally {
    unregFoo?.();
    unregFeishu?.();
    g[CORE_HANDSHAKE_KEY] = prevHandshake;
    g[BRIDGE_SILENCE_KEY] = prevSilence;
    g[RELAY_AUTHORITIES_KEY] = prevAuthorities;
  }
});
