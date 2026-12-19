import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RelayInbox } from '../src/relay-inbox.ts';
import { RelayPoller, registerRelay } from '../src/relay.ts';
import { GoalRecoveryRelay } from '../src/recovery-relay.ts';
import type { RecoveryAssessment } from '../src/recovery-assessment.ts';
import { CONTROL_PORT_KEY, CORE_HANDSHAKE_KEY, RELAY_OWNER_KEY } from '../src/internal-control.ts';

test('an injection receipt cannot invalidate the leaf fenced for delayed core admission', async () => {
  const globals = globalThis as unknown as Record<symbol, any>;
  const previousFlags = globals[CORE_HANDSHAKE_KEY];
  const previousOwner = globals[RELAY_OWNER_KEY];
  let leaf = 'before-injection';
  let now = 1000;
  let submittedContent: object | undefined;
  const inbox = new RelayInbox(':memory:');
  const id = inbox.enqueue({kind: 'result', subject: 'task'});
  globals[CORE_HANDSHAKE_KEY] = {session: true, agent: true, loop: true, bridge: true};
  globals[RELAY_OWNER_KEY] = () => ({pid: process.pid, profile: 'default', sessionId: 's',
    generation: 'telegram-generation', epoch: 'leader-epoch', leafId: leaf,
    target: {chatId: 123}, idle: true});
  const pi = {
    on: () => {}, registerTool: () => {}, sendMessage: () => {},
    sendUserMessage: (content: object) => { submittedContent = content; },
    appendEntry: () => { leaf = 'after-injection-entry'; },
  } as any;
  const relay = registerRelay({pi, inbox, generation: 'g', quietMs: 0, now: () => now,
    isStillValid: () => true, render: () => 'read the result'});
  try {
    relay.poller.attach({isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's'});
    await relay.poller.tick();
    assert.ok(submittedContent, 'the runtime received the internal message');
    const capability = globals[CONTROL_PORT_KEY].take(submittedContent);
    assert.ok(capability, 'the exact content object carried the capability');
    now += 6000; // Real Pi preflight can take longer than the former five-second window.
    assert.equal(capability.check(), true, 'the session entry created by injection must not invalidate the owner');
    assert.equal(inbox.get(id)?.state, 'consumed');
    assert.equal(capability.check(), true, 'the durable consumption receipt must not invalidate the same guarded turn');
  } finally {
    relay.dispose(); inbox.close();
    globals[CORE_HANDSHAKE_KEY] = previousFlags;
    globals[RELAY_OWNER_KEY] = previousOwner;
  }
});

test('a user turn arriving after injection invalidates the pending internal turn', async () => {
  const globals = globalThis as unknown as Record<symbol, any>;
  const previousFlags = globals[CORE_HANDSHAKE_KEY];
  const previousOwner = globals[RELAY_OWNER_KEY];
  let leaf = 'relay-leaf';
  const diagnostics:Array<{message:string;data:any}>=[];
  let submittedContent: object | undefined;
  const inbox = new RelayInbox(':memory:');
  const id = inbox.enqueue({kind: 'result', subject: 'task'});
  globals[CORE_HANDSHAKE_KEY] = {session: true, agent: true, loop: true, bridge: true};
  globals[RELAY_OWNER_KEY] = () => ({pid: process.pid, profile: 'default', sessionId: 's',
    generation: 'telegram-generation', epoch: 'leader-epoch', leafId: leaf,
    target: {chatId: 123}, idle: true});
  const relay = registerRelay({pi: {
    on: () => {}, registerTool: () => {}, sendMessage: () => {},
    sendUserMessage: (content: object) => { submittedContent = content; },
    appendEntry: () => {},
  } as any, inbox, generation: 'g', quietMs: 0,
    isStillValid: () => true, render: () => 'read the result',onLog:(message,data)=>{diagnostics.push({message,data});}});
  try {
    relay.poller.attach({isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's'});
    await relay.poller.tick();
    assert.ok(submittedContent);
    const capability = globals[CONTROL_PORT_KEY].take(submittedContent);
    assert.ok(capability);
    leaf = 'user-turn-leaf';
    assert.equal(capability.check(), false);
    assert.equal(inbox.get(id)?.state, 'enqueued');
    const diagnostic=diagnostics.find(d=>d.message==='relay: core admission rejected')!;
    assert.equal(diagnostic.data.reason,'owner_changed');assert.deepEqual(diagnostic.data.changedFields,['leafId']);
    assert.ok(!JSON.stringify(diagnostic).includes('user-turn-leaf'),'不记录真实身份值');
  } finally {
    relay.dispose(); inbox.close();
    globals[CORE_HANDSHAKE_KEY] = previousFlags;
    globals[RELAY_OWNER_KEY] = previousOwner;
  }
});

test('two relay instances sharing a database cannot inject the same event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-owners-'));
  const first = new RelayInbox(join(dir, 'relay.db'));
  const second = new RelayInbox(join(dir, 'relay.db'));
  const id = first.enqueue({kind: 'result', subject: 'task'});
  const injected: string[] = [];
  const makePoller = (inbox: RelayInbox, generation: string) => new RelayPoller({
    inbox, generation, quietMs: 0, isStillValid: () => true, render: () => 'work',
    appendEntry: () => {}, sendMessage: () => { injected.push(generation); },
  });
  const a = makePoller(first, 'first');
  const b = makePoller(second, 'second');
  try {
    a.attach({isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 'a'});
    b.attach({isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 'b'});
    await Promise.all([a.tick(), b.tick()]);
    assert.equal(injected.length, 1);
    assert.equal(first.get(id)?.state, 'enqueued');
    assert.equal(first.get(id)?.attempts, 1);
  } finally {
    a.detach(); b.detach(); first.close(); second.close(); rmSync(dir, {recursive: true, force: true});
  }
});

test('an unrelated agent_start does not prove the relay message was consumed', async () => {
  const inbox = new RelayInbox(':memory:');
  const id = inbox.enqueue({ kind: 'result', subject: 'task' });
  const poller = new RelayPoller({ inbox, generation: 'g', quietMs: 0,
    sendMessage: () => {}, appendEntry: () => {}, isStillValid: () => true, render: () => 'work' });
  try {
    poller.attach({ isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's' });
    await poller.tick();
    poller.onAgentStart();
    assert.equal(inbox.get(id)?.state, 'enqueued');
  } finally { poller.detach(); inbox.close(); }
});

test('a fabricated action receipt cannot close an event', () => {
  const inbox = new RelayInbox(':memory:');
  try {
    const id = inbox.enqueue({ kind: 'result', subject: 'task' });
    inbox.claim(id, { generation: 'g', sessionId: 's', pid: 1 });
    assert.throws(() => inbox.complete(id, { kind: 'action', actionId: 'invented', evidence: 'claimed', summary: 'done' }));
    assert.equal(inbox.get(id)?.state, 'enqueued');
  } finally { inbox.close(); }
});

test('an expired claimant cannot register work before recovery has run', () => {
  let now = 1000;
  const inbox = new RelayInbox(':memory:', { now: () => now, leaseMs: 1000 });
  try {
    const id = inbox.enqueue({ kind: 'result', subject: 'task' });
    const owner = { generation: 'g', sessionId: 's', pid: 1 };
    inbox.claim(id, owner);
    now += 1001;
    assert.throws(() => inbox.registerAction({ eventId: id, kind: 'review', owner, currentGeneration: 'g' }));
  } finally { inbox.close(); }
});

for (const scenario of ['copied identity', 'cancelled', 'changed session', 'expired'] as const) {
  test(`relay refuses consumption with ${scenario}`, async () => {
    let now = 1000;
    let valid = true;
    let session = 'original';
    let injected: any;
    const inbox = new RelayInbox(':memory:', {now: () => now});
    const id = inbox.enqueue({kind: 'result', subject: 'task'});
    const poller = new RelayPoller({inbox, generation: 'g', quietMs: 0, confirmWindowMs: 5000, now: () => now,
      sendMessage: message => { injected = message; }, appendEntry: () => {},
      isStillValid: () => valid, render: () => 'work'});
    try {
      poller.attach({isIdle: () => true, hasPendingMessages: () => false, sessionId: () => session});
      await poller.tick();
      assert.ok(injected);
      if (scenario === 'cancelled') valid = false;
      if (scenario === 'changed session') session = 'replacement';
      if (scenario === 'expired') now += 6000;
      poller.onMessageStart({role: 'custom', ...injected,
        details: scenario === 'copied identity' ? {...injected.details} : injected.details});
      assert.notEqual(inbox.get(id)?.state, 'consumed');
      assert.throws(() => poller.activeOwner(id));
      if (scenario !== 'copied identity') assert.throws(() => poller.validateControlTurn());
    } finally { poller.detach(); inbox.close(); }
  });
}

test('异步后台核查等待期间用户开始输入，Relay 不领取或注入事件',async()=>{
 const inbox=new RelayInbox(':memory:');let idle=true,sends=0;
 const poller=new RelayPoller({inbox,generation:'g',quietMs:0,sendMessage:()=>{sends++;},appendEntry:()=>{},isStillValid:()=>{throw Error('后台不得走同步核查');},
 isStillValidAsync:async()=>{await new Promise(resolve=>setTimeout(resolve,30));idle=false;return true;},render:()=> 'test'});
 inbox.enqueue({kind:'result',subject:'async-test'});
 try{poller.attach({isIdle:()=>idle,hasPendingMessages:()=>false,sessionId:()=> 's'});await poller.tick();assert.equal(sends,0);assert.equal(inbox.listPending(1).length,1);}finally{poller.detach();inbox.close();}
});

test('异步过期检查等待时事件已被合法处理，迟到否定结果不覆盖 handled',async()=>{
 const inbox=new RelayInbox(':memory:');let release:(value:boolean)=>void=()=>{};
 const id=inbox.enqueue({kind:'result',subject:'race'});
 const pending=inbox.expireStaleAsync(()=>new Promise<boolean>(resolve=>{release=resolve;}));
 try{
  const owner={generation:'g',sessionId:'s',pid:process.pid};const claim=inbox.claim(id,owner)!;
  assert.equal(inbox.consume(id,claim.token,{eventId:id,sessionId:'s',at:Date.now()}),true);
  inbox.complete(id,{kind:'terminal',evidence:'isolated fixture',summary:'done'},{...owner,token:claim.token});
  release(false);assert.equal(await pending,0);assert.equal(inbox.get(id)?.state,'handled');
 }finally{release(false);await pending;inbox.close();}
});

test('异步过期检查把 unknown 当作暂时读不到，不淘汰事件', async () => {
  const inbox = new RelayInbox(':memory:');
  const id = inbox.enqueue({kind: 'result', subject: 'unknown-evidence'});
  try {
    assert.equal(await inbox.expireStaleAsync(async () => 'unknown'), 0);
    assert.equal(inbox.get(id)?.state, 'pending', '读不到证据不能当作主体变更');
    assert.equal(await inbox.expireStaleAsync(async () => false), 1);
    assert.equal(inbox.get(id)?.state, 'expired');
  } finally { inbox.close(); }
});

test('领取后异步核查为 unknown 时释放租约，下一轮再核实', async () => {
  const inbox = new RelayInbox(':memory:');
  const id = inbox.enqueue({kind: 'result', subject: 'claim-unknown'});
  let validity: boolean | 'unknown' = 'unknown';
  let sends = 0;
  const poller = new RelayPoller({inbox, generation: 'g', quietMs: 0, now: () => 1000,
    sendMessage: () => { sends++; }, appendEntry: () => {},
    isStillValid: () => true, isStillValidAsync: async () => validity, render: () => 'work'});
  try {
    poller.attach({isIdle: () => true, hasPendingMessages: () => false, sessionId: () => 's'});
    await poller.tick();
    assert.equal(sends, 0);
    assert.equal(inbox.get(id)?.state, 'pending', 'unknown 只释放租约，不作废事件');
    validity = true;
    await poller.tick();
    assert.equal(sends, 1, '证据恢复后同一事件仍可注入');
  } finally { poller.detach(); inbox.close(); }
});

test('恢复事件在进程证据暂时读不到时返回 unknown，不按主体变更作废', async () => {
  const base: RecoveryAssessment = {version: 1, goalId: 'g', status: 'needs_reconciliation', runId: 'r', runStatus: 'running',
    agent: 'pi-runner', origin: 'initial', workspace: null, action: 'await-stop-proof', executable: false,
    blockers: ['worker 停止未证实：无法查询 PID 999991：超时'], summary: '等待停止证明', nextAction: '保留不确定性',
    fingerprint: 'drifted-by-probe', exit: null, partialFiles: [], partialFilesSkipped: 0,
    support: {count: 0, max: 1, spentMs: 0, budgetMs: 6000, cumulativeLimitMs: 0, remaining: 1}, requestTimeoutMs: 6000,
    externalEffectSignals: [], processEvidenceUnknown: true};
  const protocol = {getGoal: () => ({status: 'needs_reconciliation', activeRunId: 'r'})} as any;
  const event = {subject: 'goal-recovery:g', runId: 'r', revision: 'authorized'} as any;
  const relay = new GoalRecoveryRelay(protocol, {} as any,
    () => ({...base, action: 'handoff-check', executable: true, fingerprint: 'authorized', processEvidenceUnknown: false}),
    async () => base);
  assert.equal(await relay.validAsync(event), 'unknown');
  const changed = new GoalRecoveryRelay(protocol, {} as any, () => base as any,
    async () => ({...base, processEvidenceUnknown: false}));
  assert.equal(await changed.validAsync(event), false, '证据可读且确实不一致时才作废');
});
