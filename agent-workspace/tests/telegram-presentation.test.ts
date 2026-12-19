import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TelegramActivityContext, TelegramActivityEvent } from '@llblab/pi-telegram/activity';
import { createPresentation, densityPreferences, type Density } from '../src/telegram-presentation.ts';

function harness() {
  let time = 1000;
  let density: Density = 'thinking';
  const sent: string[] = [], edited: string[] = [], deleted: unknown[] = [], errors: string[] = [];
  const handle = { target: { chatId: 123, threadId: 9 }, generation: 'g1', messageIds: [1] };
  const ctx = {
    async send(view: { text: string }) { sent.push(view.text); return { ok: true, value: handle }; },
    async edit(_handle: unknown, view: { text: string }) { edited.push(view.text); return { ok: true, value: handle }; },
    async delete(value: unknown) { deleted.push(value); return { ok: true, value: undefined }; },
  } as unknown as TelegramActivityContext;
  const runtime = createPresentation({ now: () => time, density: () => density, onError: e => errors.push(e) });
  const emit = (event: Record<string, unknown>) => runtime.accept({ activityId: 'a1', sequence: 1, source: 'telegram', target: handle.target, replyToMessageId: 42, timestamp: time, ...event } as TelegramActivityEvent, ctx);
  return { runtime, emit, ctx, sent, edited, deleted, errors, time: (v: number) => { time = v; }, density: (v: Density) => { density = v; } };
}

test('live timer starts at processing time; queue wait is reported only in the receipt', async () => {
  const h = harness();
  h.runtime.observe({ message: { chat: { id: 123 }, message_thread_id: 9, message_id: 42 } });
  h.time(4000); h.emit({ type: 'agent-start' }); await h.runtime.idle();
  assert.match(h.sent[0], /已用时 0\.0 秒/);
  assert.doesNotMatch(h.sent[0], /排队/);
  h.emit({ type: 'tool-start', toolCallId: 't1', toolName: 'session_search', args: { secret: 'NEVER_SHOW' } });
  h.time(7000); h.runtime.tick(); await h.runtime.idle();
  assert.match(h.edited[0], /检索历史会话/);
  assert.match(h.edited[0], /已用时 3\.0 秒/);
  h.emit({ type: 'tool-end', toolCallId: 't1', toolName: 'session_search', result: 'NEVER_SHOW', isError: true });
  h.emit({ type: 'agent-end' }); await h.runtime.idle(); assert.equal(h.sent.length, 1);
  h.time(9000); h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent[1], /^⏱ 处理 5\.0 秒 · 排队 3\.0 秒/);
  assert.match(h.sent[1], /⚠️ 工具失败 1 次/);
  assert.equal(h.deleted.length, 1);
  h.emit({ type: 'agent-settled' }); h.runtime.tick(); await h.runtime.idle();
  assert.equal(h.sent.length, 2);
  assert.doesNotMatch([...h.sent, ...h.edited].join(''), /NEVER_SHOW/);
});

test('settled receipt breaks usage into input, cache read/write and output, and identifies model changes', async () => {
  const h = harness();
  h.emit({ type: 'agent-start' });
  h.runtime.recordUsage({ role: 'assistant', model: 'model-a', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, cost: { total: 0.0123 } } });
  h.runtime.recordUsage({ role: 'assistant', model: 'model-b', usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } } });
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /model-a、model-b · 输入 150 · 缓存读 30 · 缓存写 10 · 输出 25（2 次调用）/);
  assert.match(h.sent.at(-1)!, /本轮约 \$0\.014/);
  assert.doesNotMatch(h.sent.at(-1)!, /含缓存|未报告用量/);
  assert.doesNotMatch(h.sent.at(-1)!, /工具失败/);
});

test('recorded greeting usage shows cumulative calls and omits the cost line instead of implying free usage', async () => {
  const h = harness();
  h.emit({ type: 'agent-start' });
  for (const [input, output, cacheRead] of [[306452, 722, 0], [295637, 740, 11904], [1354, 1229, 307456]]) {
    h.runtime.recordUsage({ role: 'assistant', model: 'deepseek/deepseek-v4.1-flash', usage: { input, output, cacheRead, cacheWrite: 0, cost: { total: 0 } } });
  }
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /deepseek\/deepseek-v4\.1-flash · 输入 603\.4k · 缓存读 319\.4k · 缓存写 0 · 输出 2\.7k（3 次调用）/);
  assert.doesNotMatch(h.sent.at(-1)!, /\$|本轮约|费用未知/);
});

test('missing or invalid cost keeps tokens and omits the cost line rather than showing a partial total', async () => {
  for (const cost of [undefined, { total: NaN }, { total: -1 }]) {
    const h = harness(); h.emit({ type: 'agent-start' });
    h.runtime.recordUsage({ role: 'assistant', model: 'priced', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } });
    h.runtime.recordUsage({ role: 'assistant', model: 'unpriced', usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost } });
    h.emit({ type: 'agent-settled' }); await h.runtime.idle();
    assert.match(h.sent.at(-1)!, /输入 30 · 缓存读 0 · 缓存写 0 · 输出 10（2 次调用）/);
    assert.doesNotMatch(h.sent.at(-1)!, /\$|本轮约|费用未知/);
  }
});

test('a zero price still counts as a reported price, so the line totals what each call reported', async () => {
  const h = harness(); h.emit({ type: 'agent-start' });
  h.runtime.recordUsage({ role: 'assistant', model: 'priced', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } });
  h.runtime.recordUsage({ role: 'assistant', model: 'free-plan', usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } });
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /输入 30 · 缓存读 0 · 缓存写 0 · 输出 10（2 次调用）/);
  assert.match(h.sent.at(-1)!, /本轮约 \$0\.010/);
});

test('quiet mode keeps a single compact total line without the breakdown', async () => {
  const h = harness(); h.density('quiet');
  h.emit({ type: 'agent-start' });
  h.runtime.recordUsage({ role: 'assistant', model: 'model-a', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, cost: { total: 0.0123 } } });
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /model-a · 本轮累计 160 tokens（1 次调用，含缓存）/);
  assert.doesNotMatch(h.sent.at(-1)!, /缓存读|缓存写/);
});

test('calls without usable token usage are excluded from the totals and named on the line', async () => {
  const h = harness(); h.emit({ type: 'agent-start' });
  h.runtime.recordUsage({ role: 'assistant', model: 'model-a', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } });
  h.runtime.recordUsage({ role: 'assistant', model: 'model-a', usage: { input: 10, output: 5, cacheRead: undefined as unknown as number, cacheWrite: 0 } });
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /输入 10 · 缓存读 0 · 缓存写 0 · 输出 5（1 次调用，另有 1 次调用未报告用量）/);
});

test('a turn whose usage was never usable reports that instead of zeros', async () => {
  const h = harness(); h.emit({ type: 'agent-start' });
  h.runtime.recordUsage({ role: 'assistant', model: 'model-a', usage: { input: NaN, output: 1, cacheRead: 0, cacheWrite: 0 } });
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /模型与用量暂无数据（1 次调用未报告用量）/);
});

test('missing token fields or an entire usage object cannot leave a partial whole-turn fee', async () => {
  for (const mode of ['quiet', 'thinking', 'tools', 'verbose'] as const) {
    for (const usage of [undefined, { input: 20, output: 5, cacheWrite: 0 }]) {
      const h = harness(); h.density(mode); h.emit({ type: 'agent-start' });
      h.runtime.recordUsage({ role: 'assistant', model: 'priced', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } });
      h.runtime.recordUsage({ role: 'assistant', model: 'unknown-usage', usage });
      h.emit({ type: 'agent-settled' }); await h.runtime.idle();
      const receipt = h.sent.at(-1)!;
      assert.match(receipt, /另有 1 次调用未报告用量/, mode);
      assert.match(receipt, /unknown-usage/, '用量缺失不能抹掉已观察到的模型');
      assert.doesNotMatch(receipt, /本轮约|\$/, '未知调用价格不能被部分合计掩盖');
      if (mode === 'quiet') assert.equal(receipt.split('\n').length, 2, '简洁模式仍仅用一行显示合计及未知提示');
    }
  }
});

test('reported baseline prices are summed independently of token completeness', async () => {
  const h = harness(); h.emit({ type: 'agent-start' });
  h.runtime.recordUsage({ role: 'assistant', model: 'priced', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } });
  h.runtime.recordUsage({ role: 'assistant', model: 'priced-without-cache-fields', usage: { input: 20, output: 5, cost: { total: 0.02 } } });
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /另有 1 次调用未报告用量/);
  assert.match(h.sent.at(-1)!, /本轮约 \$0\.030/, '完整的基准价格仍能正确累计，不因 token 缺失少算');
});

test('prices can remain known when every response lacks token fields', async () => {
  const h = harness(); h.emit({ type: 'agent-start' });
  h.runtime.recordUsage({ role: 'assistant', model: 'priced', usage: { cost: { total: 0.02 } } });
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /暂无数据（1 次调用未报告用量）/);
  assert.match(h.sent.at(-1)!, /本轮约 \$0\.020/);
});

test('missing entire usage is unknown while non-assistant messages never count as calls', async () => {
  const h = harness(); h.emit({ type: 'agent-start' });
  h.runtime.recordUsage({ role: 'user', model: 'irrelevant' });
  h.runtime.recordUsage({ role: 'assistant', model: 'missing' });
  h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent.at(-1)!, /暂无数据（1 次调用未报告用量）/);
  assert.doesNotMatch(h.sent.at(-1)!, /\$|2 次调用|0 tokens/);
});

test('four density modes show bounded summaries, never reasoning or raw tool payloads', async () => {
  for (const mode of ['quiet', 'thinking', 'tools', 'verbose'] as const) {
    const h = harness(); h.density(mode); h.emit({ type: 'agent-start' }); await h.runtime.idle();
    h.emit({ type: 'reasoning-delta', delta: 'PRIVATE_REASONING' });
    for (let i = 0; i < 8; i++) {
      h.emit({ type: 'tool-start', toolCallId: `t${i}`, toolName: 'read', args: 'PRIVATE_ARGS' });
      h.emit({ type: 'tool-end', toolCallId: `t${i}`, toolName: 'read', result: 'PRIVATE_RESULT', isError: false });
    }
    h.emit({ type: 'tool-start', toolCallId: 'last', toolName: 'knowledge_search' });
    h.time(4000); h.runtime.tick(); await h.runtime.idle();
    const frame = h.edited.at(-1)!;
    assert.equal(frame.split('\n').length, mode === 'verbose' ? 7 : mode === 'tools' ? 4 : 1);
    assert.match(frame, mode === 'quiet' ? /正在处理/ : /检索知识库/);
    assert.doesNotMatch([...h.sent, ...h.edited].join(''), /PRIVATE_/);
    h.runtime.stop();
  }
});

test('target correlation fails closed, local turns stay silent, shutdown cancels queued updates', async () => {
  const h = harness();
  h.emit({ type: 'agent-start', source: 'local' }); await h.runtime.idle(); assert.equal(h.sent.length, 0);
  h.runtime.observe({ message: { chat: { id: 999 }, message_thread_id: 9, message_id: 42 } });
  h.time(4000); h.emit({ type: 'agent-start' }); await h.runtime.idle();
  assert.match(h.sent[0], /已用时 0\.0 秒/);
  h.time(5000); h.emit({ type: 'agent-settled' }); await h.runtime.idle();
  assert.match(h.sent[1], /处理 1\.0 秒/);
  assert.doesNotMatch(h.sent[1], /排队/);
  // Shutdown suppresses the queued status publish but still emits the interrupted receipt.
  h.emit({ type: 'agent-start', activityId: 'a2' }); h.runtime.stop(); await h.runtime.idle();
  assert.equal(h.sent.length, 3);
  assert.match(h.sent[2], /本轮中止/);
});

test('transport failure is not retried every tick and cannot block lifecycle', async () => {
  const h = harness(); let calls = 0;
  h.ctx.send = async () => { calls++; return { ok: false, reason: 'commit-unknown', message: 'unknown' }; };
  h.emit({ type: 'agent-start' }); await h.runtime.idle();
  h.runtime.tick(); h.runtime.tick(); await h.runtime.idle();
  assert.equal(calls, 1); assert.equal(h.errors.length, 1);
  h.runtime.stop();
});

test('a queued next turn cannot discard the previous completion receipt', async () => {
  const h = harness();
  h.emit({ type: 'agent-start' }); await h.runtime.idle();
  h.time(4000); h.emit({ type: 'agent-settled' });
  h.emit({ type: 'agent-start', activityId: 'next' });
  await h.runtime.idle();
  assert.match(h.sent[1], /^⏱ 处理 3\.0 秒/);
  assert.match(h.sent[2], /正在处理/);
  h.runtime.stop();
});

test('a new activity id resets the timer instead of accumulating the previous turn', async () => {
  const h = harness();
  h.time(1000); h.emit({ type: 'agent-start' }); await h.runtime.idle();
  h.time(11000); h.runtime.tick(); await h.runtime.idle();
  assert.match(h.edited.at(-1)!, /已用时 10\.0 秒/);
  // The bridge re-dispatches the same message as a brand-new turn. The old run is
  // finalized and the new timer must start from zero, not from 10 seconds.
  h.time(20000); h.emit({ type: 'agent-start', activityId: 'a2' }); await h.runtime.idle();
  assert.match(h.sent[1], /本轮中止 · 已处理 19\.0 秒/);
  h.time(21000); h.runtime.tick(); await h.runtime.idle();
  assert.match(h.edited.at(-1)!, /已用时 1\.0 秒/);
  assert.doesNotMatch(h.edited.at(-1)!, /已用时 1[0-9]\./);
  h.runtime.stop();
});

test('a re-dispatched turn without a reply-to id cannot inherit the previous elapsed time', async () => {
  const h = harness();
  h.time(1000); h.emit({ type: 'agent-start', replyToMessageId: undefined }); await h.runtime.idle();
  h.time(11000); h.runtime.tick(); await h.runtime.idle();
  assert.match(h.edited.at(-1)!, /已用时 10\.0 秒/);
  // The bridge reuses the same activity id and exposes no reply-to message, so the
  // new turn is indistinguishable from a continuation. It must still start at zero.
  h.time(20000); h.emit({ type: 'agent-start', replyToMessageId: undefined }); await h.runtime.idle();
  assert.match(h.sent[1], /本轮中止 · 已处理 19\.0 秒/);
  h.time(21000); h.runtime.tick(); await h.runtime.idle();
  assert.match(h.edited.at(-1)!, /已用时 1\.0 秒/);
  h.emit({ type: 'tool-start', toolCallId: 't1', toolName: 'bash', replyToMessageId: undefined });
  h.time(50000); h.emit({ type: 'agent-settled', replyToMessageId: undefined }); await h.runtime.idle();
  assert.match(h.sent.join('\n'), /⏱ 处理 30\.0 秒/);
  assert.doesNotMatch(h.sent.join('\n'), /处理 5[0-9]|处理 [1-9][0-9][0-9]/);
  h.runtime.stop();
});

test('a stale activity id reused for a different message starts a fresh turn', async () => {
  const h = harness();
  h.time(1000); h.emit({ type: 'agent-start' }); await h.runtime.idle();
  // Same activity id (bridge failed to clear it), but a different triggering message.
  h.time(5000); h.emit({ type: 'agent-start', replyToMessageId: 43 }); await h.runtime.idle();
  assert.match(h.sent[1], /本轮中止/);
  h.time(6000); h.runtime.tick(); await h.runtime.idle();
  assert.match(h.edited.at(-1)!, /已用时 1\.0 秒/);
  h.runtime.stop();
});

test('exiting the task finalizes the frozen status message with a receipt', async () => {
  const h = harness();
  h.time(1000); h.emit({ type: 'agent-start' }); await h.runtime.idle();
  h.time(5000); h.runtime.stop(); await h.runtime.idle();
  assert.match(h.sent[1], /本轮中止 · 已处理 4\.0 秒/);
  assert.equal(h.deleted.length, 1);
});

test('a post-run continuation keeps the same activity timer', async () => {
  const h = harness();
  h.time(1000); h.emit({ type: 'agent-start' }); await h.runtime.idle();
  h.time(4000); h.emit({ type: 'agent-start' }); await h.runtime.idle();
  h.time(5000); h.runtime.tick(); await h.runtime.idle();
  assert.match(h.edited.at(-1)!, /已用时 4\.0 秒/);
  assert.equal(h.sent.length, 1);
  h.runtime.stop();
});

test('density persists and is visible to a second preference reader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-density-'));
  try {
    const path = join(dir, 'density.json'); const a = densityPreferences(path), b = densityPreferences(path);
    assert.equal(a.get(), 'thinking'); a.set('tools'); assert.equal(b.get(), 'tools');
    b.set('quiet'); assert.equal(a.get(), 'quiet');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('temporary edit failure backs off then updates the same message with current elapsed time', async () => {
  const h = harness();
  h.emit({ type: 'agent-start' });
  await h.runtime.idle();
  const edit = h.ctx.edit;
  h.ctx.edit = async handle => ({ ok: false, reason: 'transport-failed', message: 'offline', partial: handle });
  const tick = async (time: number) => { h.time(time); h.runtime.tick(); await h.runtime.idle(); };
  await tick(4000);
  h.ctx.edit = edit;
  await tick(7000);
  assert.equal(h.edited.length, 0);
  await tick(10000);
  assert.match(h.edited[0], /9\.0 秒/);
  await tick(13000);
  assert.equal(h.edited.length, 2);
  assert.equal(h.sent.length, 1);
  h.runtime.stop();
});
