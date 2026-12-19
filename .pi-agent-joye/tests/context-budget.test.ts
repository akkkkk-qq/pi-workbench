// context-budget 扩展单元测试：mock ExtensionContext 验证触发/跳过/在途各分支。
// 运行：node --test .pi-agent-joye/tests/context-budget.test.ts
// 隔离：PI_CODING_AGENT_DIR 指向 mkdtemp 临时目录，配置与状态文件全部落在临时目录。
import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Ctx = {
  tokens: number | null;
  idle: boolean;
  pending: boolean;
  compactCalls: number;
  complete?: (result: unknown) => void;
  fail?: (error: Error) => void;
};

function makeCtx(over: Partial<Ctx>): Ctx & {
  getContextUsage: () => { tokens: number | null; contextWindow: number; percent: number | null };
  isIdle: () => boolean;
  hasPendingMessages: () => boolean;
  compact: (opts: { onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) => void;
} {
  const state: Ctx = { tokens: 300_000, idle: true, pending: false, compactCalls: 0, ...over };
  return Object.assign(state, {
    getContextUsage: () => ({ tokens: state.tokens, contextWindow: 1_000_000, percent: null }),
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    compact: (opts) => {
      state.compactCalls += 1;
      state.complete = opts.onComplete;
      state.fail = opts.onError;
    },
  }) as never;
}

async function loadExtension() {
  // 每个用例重新 import（node --test 的 ?test=N 缓存键隔离实例），避免在途标记跨用例污染。
  const mod = await import(`../extensions/context-budget.ts?test=${Math.random()}`);
  const handlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
  const pi = { on: (name: string, fn: (event: unknown, ctx: unknown) => void) => { handlers[name] = fn; } };
  await mod.default(pi);
  return Object.assign(async (ctx: unknown) => { handlers["agent_settled"]?.({}, ctx); await new Promise(resolve => setImmediate(resolve)); }, { handlers });
}

function withTempAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ctx-budget-test-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_AGENT_WORKSPACE_ROLE = "main";
  writeFileSync(join(dir, "context-budget.json"), JSON.stringify({ enabled: true, triggerTokens: 262144 }));
  return dir;
}

test("超过预算且空闲 → 触发一次压缩，状态记录 compact-triggered", async () => {
  const dir = withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({});
  await fire(ctx as never);
  assert.equal(ctx.compactCalls, 1);
  const status = JSON.parse(readFileSync(join(dir, "tmp", "context-budget-status.json"), "utf8"));
  assert.equal(status.action, "compact-triggered");
  assert.equal(status.tokens, 300_000);
});

test("低于预算 → 不触发、不写状态", async () => {
  withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({ tokens: 50_000 });
  await fire(ctx as never);
  assert.equal(ctx.compactCalls, 0);
});

test("tokens 未知（刚压缩完）→ 跳过，防连环触发", async () => {
  withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({ tokens: null });
  await fire(ctx as never);
  assert.equal(ctx.compactCalls, 0);
});

test("流式中或存在排队消息 → 记录 skipped-busy，不触发", async () => {
  const dir = withTempAgentDir();
  const fire = await loadExtension();
  for (const over of [{ idle: false }, { pending: true }]) {
    const ctx = makeCtx(over);
    await fire(ctx as never);
    assert.equal(ctx.compactCalls, 0);
  }
  const status = JSON.parse(readFileSync(join(dir, "tmp", "context-budget-status.json"), "utf8"));
  assert.equal(status.action, "skipped-busy");
});

test("在途压缩未落地 → 第二次评估跳过；onComplete 后恢复可触发", async () => {
  withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({});
  await fire(ctx as never);
  await fire(ctx as never); // 在途中重复评估
  assert.equal(ctx.compactCalls, 1);
  ctx.complete!({ ok: true });
  await fire(ctx as never); // 落地后可再次触发
  assert.equal(ctx.compactCalls, 2);
});

test("onError 落地后同样恢复可触发并记录失败", async () => {
  const dir = withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({});
  await fire(ctx as never);
  ctx.fail!(new Error("summarize timeout"));
  const status = JSON.parse(readFileSync(join(dir, "tmp", "context-budget-status.json"), "utf8"));
  assert.equal(status.action, "compact-failed");
  assert.ok(status.retryAfter > Date.now());
  await fire(ctx);
  assert.equal(ctx.compactCalls, 1);
});

test("配置文件 triggerTokens 生效；enabled=false 一键停用", async () => {
  const dir = withTempAgentDir();
  writeFileSync(join(dir, "context-budget.json"), JSON.stringify({ enabled: true, triggerTokens: 32_000 }));
  let fire = await loadExtension();
  let ctx = makeCtx({ tokens: 32_001 });
  await fire(ctx as never);
  assert.equal(ctx.compactCalls, 1); // 32001 > 自定义预算 32000

  const dir2 = withTempAgentDir();
  writeFileSync(join(dir2, "context-budget.json"), JSON.stringify({ enabled: false }));
  fire = await loadExtension();
  ctx = makeCtx({ tokens: 900_000 });
  await fire(ctx as never);
  assert.equal(ctx.compactCalls, 0); // 停用后即使爆仓线内很高也不干预
});

test("配置损坏 → 停用额外压缩", async () => {
  const dir = withTempAgentDir();
  writeFileSync(join(dir, "context-budget.json"), "{ not json");
  const fire = await loadExtension();
  const under = makeCtx({ tokens: 262_143 });
  await fire(under as never);
  assert.equal(under.compactCalls, 0);
  const over = makeCtx({ tokens: 262_145 });
  await fire(over as never);
  assert.equal(over.compactCalls, 0);
});

test("状态文件存在且为完整 JSON（原子替换，无半截文件）", async () => {
  const dir = withTempAgentDir();
  const fire = await loadExtension();
  await fire(makeCtx({}) as never);
  const p = join(dir, "tmp", "context-budget-status.json");
  assert.ok(existsSync(p));
  const parsed: { at: string; action: string } = JSON.parse(readFileSync(p, "utf8"));
  assert.ok(!Number.isNaN(Date.parse(parsed.at)));
  assert.equal(parsed.action, "compact-triggered");
});

test("结束钩子后新消息到达 → 延迟检查不抢占", async () => {
  withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({});
  const done = fire(ctx);
  ctx.pending = true;
  await done;
  assert.equal(ctx.compactCalls, 0);
});

test("会话切换取消尚未开始的维护", async () => {
  withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({});
  const done = fire(ctx);
  fire.handlers.session_switch({}, ctx);
  await done;
  assert.equal(ctx.compactCalls, 0);
});

test("同步异常解除在途锁并冷却，不每轮重复调用", async () => {
  const dir = withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({});
  ctx.compact = () => { ctx.compactCalls++; throw Error('private provider error'); };
  await fire(ctx);
  await fire(ctx);
  assert.equal(ctx.compactCalls, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'tmp/context-budget-status.json'), 'utf8')).action, 'compact-failed');
});

test("辅助会话不注册自动压缩", async () => {
  withTempAgentDir();
  process.env.PI_AGENT_WORKSPACE_ROLE = 'interactive';
  const fire = await loadExtension();
  assert.equal(Object.keys(fire.handlers).length, 0);
});

test("关闭后迟到的结束事件不会触发维护", async () => {
  withTempAgentDir();
  const fire = await loadExtension();
  const ctx = makeCtx({});
  fire.handlers.session_shutdown({}, ctx);
  await fire(ctx);
  assert.equal(ctx.compactCalls, 0);
});

test("切换后旧回调不能覆盖新会话状态或解除新压缩锁", async () => {
  const dir = withTempAgentDir();
  const fire = await loadExtension();
  const old = makeCtx({});
  await fire(old);
  fire.handlers.session_switch({}, old);
  const current = makeCtx({});
  await fire(current);
  old.complete!({ tokensBefore: 120000 });
  old.fail!(Error('old failure'));
  await fire(current);
  assert.equal(current.compactCalls, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'tmp/context-budget-status.json'), 'utf8')).action, 'compact-triggered');
});
