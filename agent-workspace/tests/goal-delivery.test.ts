import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DeliveryNotSentError, DeliveryOutcomeUnknownError } from '../src/delivery-contract.mjs';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { deliverGoal, type GoalDeliveryDeps, type GoalDeliveryTransport } from '../src/goal-delivery.ts';
import { GoalEvents } from '../src/goal-events.ts';
import { renderMobileReport } from '../src/mobile-report.mjs';
import { PagePublications } from '../src/page-publication.ts';

function createAcceptedFixture(
  t: test.TestContext,
  options: {
    deliveryFileName?: string;
    pageDelivery?: { destination: string; visibility: 'private' | 'public' };
    gitRepo?: boolean;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'goal-delivery-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const dbPath = join(root, 'state.db');
  const delivery = new DeliveryProtocol(dbPath);
  const goalEvents = new GoalEvents(dbPath);
  writeFileSync(
    join(root, 'telegram.json'),
    JSON.stringify({ profiles: { default: { botToken: 'synthetic-token', allowedUserId: 123 } } }),
  );
  if (options.pageDelivery) {
    writeFileSync(
      join(root, 'page-publishing.json'),
      JSON.stringify({
        destinations: [{
          destination: options.pageDelivery.destination,
          visibility: options.pageDelivery.visibility,
          authorized: true,
          uploadBaseUrl: 'https://upload.example.test/reports/',
          viewBaseUrl: 'https://reports.example.test/reports/',
        }],
      }),
    );
  }
  const trackedFile = join(workspace, 'src.txt');
  if (options.gitRepo) {
    execFileSync('git', ['init'], { cwd: workspace, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace, stdio: 'pipe' });
    writeFileSync(trackedFile, 'v1\n');
    execFileSync('git', ['add', 'src.txt'], { cwd: workspace, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'pipe' });
  }

  const goal = delivery.createGoal({
    title: '交付边界测试目标',
    instruction: '验证发送前失败与发网后未知边界',
    acceptance: [{ text: '产物存在且通过验收' }],
    ...(options.deliveryFileName ? { deliveryFileName: options.deliveryFileName } : {}),
    ...(options.pageDelivery ? { pageDelivery: options.pageDelivery } : {}),
  });
  const started = delivery.startRun(goal.id, 'fixture-worker', workspace);
  const runId = started.activeRunId!;
  const fileName = options.deliveryFileName ?? 'report.md';
  const artifactPath = join(workspace, 'acceptance-reports', runId, fileName);
  mkdirSync(dirname(artifactPath), { recursive: true });
  const originalBytes = options.pageDelivery
    ? Buffer.from(renderMobileReport('# 手机报告\n\n已验收内容'))
    : Buffer.from('# 验收报告\n\n真实正文\n');
  writeFileSync(artifactPath, originalBytes);

  delivery.submitRun(goal.id, runId, { summary: '夹具产物已生成', artifacts: [artifactPath] });
  delivery.recordAcceptanceForFixture(goal.id, true, '已核对产物内容', runId);

  t.after(() => {
    goalEvents.close();
    delivery.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  return { root, workspace, dbPath, delivery, goalEvents, goalId: goal.id, runId, artifactPath, originalBytes, trackedFile };
}

test('产物缺失、不可读或哈希变更时 deliverGoal 记为 failed（0 次发送），恢复原产物后手工补发成功且只发 1 次', async (t) => {
  const f = createAcceptedFixture(t, { deliveryFileName: 'report.md' });
  let fetchCalls = 0;
  const transport: GoalDeliveryTransport = {
    agentDir: f.root,
    publicationDb: f.dbPath,
    async sendText() { throw new Error('文件交付不应调用 sendText'); },
    fetch: (async () => {
      fetchCalls++;
      return Response.json({
        ok: true,
        result: {
          message_id: 501,
          chat: { id: 123 },
          document: { file_name: 'report.md', file_size: f.originalBytes.length },
        },
      });
    }) as typeof fetch,
  };
  const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };

  // 1) 产物缺失 → 归类为 failed，发送函数调用 0 次
  rmSync(f.artifactPath);
  await assert.rejects(deliverGoal(deps, f.goalId, true), (error: unknown) => {
    assert.ok(error instanceof DeliveryNotSentError, '发送前缺失产物必须抛 DeliveryNotSentError');
    return true;
  });
  assert.equal(fetchCalls, 0);
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed');
  assert.equal(f.delivery.getGoal(f.goalId).status, 'accepted');

  // 自动重试不会盲目重发 failed 记录
  const autoSkipped = await deliverGoal(deps, f.goalId, true);
  assert.match(autoSkipped, /不会重复发送/);
  assert.equal(fetchCalls, 0);

  // 2) 产物不可读（路径为目录，readFileSync/statSync 失败）→ 手工补发仍记为 failed，0 次发送
  mkdirSync(f.artifactPath, { recursive: true });
  await assert.rejects(deliverGoal(deps, f.goalId, false), DeliveryNotSentError);
  assert.equal(fetchCalls, 0);
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed');
  rmSync(f.artifactPath, { recursive: true, force: true });

  // 3) 替换为不同字节的产物 → 手工补发强制重新核验 SHA-256，仍拒绝发送并记为 failed
  writeFileSync(f.artifactPath, '# 篡改后的报告\n');
  await assert.rejects(deliverGoal(deps, f.goalId, false), (error: unknown) => {
    assert.ok(error instanceof DeliveryNotSentError);
    assert.match(error.message, /产物变化/);
    return true;
  });
  assert.equal(fetchCalls, 0);
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed');

  // 4) 恢复原产物后手工补发成功并严格只发送 1 次
  writeFileSync(f.artifactPath, f.originalBytes);
  const reply = await deliverGoal(deps, f.goalId, false);
  assert.match(reply, /消息 ID：501/);
  assert.equal(fetchCalls, 1);
  assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered');
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'success');
});

test('源码快照变化时 deliverGoal 记为 failed（0 次发送），恢复快照后手工补发重新核验并成功', async (t) => {
  const f = createAcceptedFixture(t, { gitRepo: true });
  let sendTextCalls = 0;
  const transport: GoalDeliveryTransport = {
    agentDir: f.root,
    publicationDb: f.dbPath,
    fetch: (async () => { throw new Error('文本交付不应调用 fetch'); }) as typeof fetch,
    async sendText() {
      sendTextCalls++;
      return { ok: true, value: { target: { chatId: 123 }, messageIds: [601] } };
    },
  };
  const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };

  writeFileSync(f.trackedFile, 'v2-dirty\n');
  await assert.rejects(deliverGoal(deps, f.goalId, true), (error: unknown) => {
    assert.ok(error instanceof DeliveryNotSentError);
    assert.match(error.message, /源码快照变化/);
    return true;
  });
  assert.equal(sendTextCalls, 0);
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed');

  // 源码仍未恢复时，手工补发仍须重新校验源码快照并拦截
  await assert.rejects(deliverGoal(deps, f.goalId, false), (error: unknown) => {
    assert.ok(error instanceof DeliveryNotSentError);
    assert.match(error.message, /源码快照变化/);
    return true;
  });
  assert.equal(sendTextCalls, 0);
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed');

  // 恢复源码快照后手工补发成功
  writeFileSync(f.trackedFile, 'v1\n');
  const reply = await deliverGoal(deps, f.goalId, false);
  assert.match(reply, /601/);
  assert.equal(sendTextCalls, 1);
  assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered');
});

test('发网成功后 confirmDelivery 抛错（文件/文本/页面）均记为 unknown，手工补发被拒绝且发送次数严格为 1', async (t) => {
  // 1) 文件交付：发网期间产物被删除，导致 confirmDelivery 内部的 assertArtifacts 抛错
  {
    const f = createAcceptedFixture(t, { deliveryFileName: 'report.md' });
    let fetchCalls = 0;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      async sendText() { throw new Error('不应调用 sendText'); },
      fetch: (async () => {
        fetchCalls++;
        // 模拟 Telegram 已收件并即将返回回执，但此时磁盘产物已被删，触发 confirmDelivery 内 assertArtifacts 失败
        rmSync(f.artifactPath);
        return Response.json({
          ok: true,
          result: {
            message_id: 701,
            chat: { id: 123 },
            document: { file_name: 'report.md', file_size: f.originalBytes.length },
          },
        });
      }) as typeof fetch,
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, false), (error: unknown) => {
      assert.ok(!(error instanceof DeliveryNotSentError), '发网后 confirmDelivery 抛错绝不能归类为 DeliveryNotSentError');
      return true;
    });
    assert.equal(fetchCalls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');
    assert.equal(f.delivery.getGoal(f.goalId).status, 'accepted');

    // 即使恢复原产物，手工补发也必须被拒绝，防止重复发送文件
    writeFileSync(f.artifactPath, f.originalBytes);
    const blocked = await deliverGoal(deps, f.goalId, false);
    assert.match(blocked, /不会重复发送/);
    assert.equal(fetchCalls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');
  }

  // 2) 文本交付：sendText 已成功返回 messageIds，但随后 confirmDelivery 内部 assertArtifacts 抛错
  {
    const f = createAcceptedFixture(t);
    let sendTextCalls = 0;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      fetch: (async () => { throw new Error('不应调用 fetch'); }) as typeof fetch,
      async sendText() {
        sendTextCalls++;
        writeFileSync(f.artifactPath, '# 发网后被改动\n');
        return { ok: true, value: { target: { chatId: 123 }, messageIds: [702] } };
      },
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, false), (error: unknown) => {
      assert.ok(!(error instanceof DeliveryNotSentError));
      assert.match(String(error), /产物变化/);
      return true;
    });
    assert.equal(sendTextCalls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');

    writeFileSync(f.artifactPath, f.originalBytes);
    const blocked = await deliverGoal(deps, f.goalId, false);
    assert.match(blocked, /不会重复发送/);
    assert.equal(sendTextCalls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');
  }

  // 3) 页面交付：Telegram sendMessage 返回有效回执后 confirmDelivery 抛错
  {
    const f = createAcceptedFixture(t, {
      deliveryFileName: 'report.html',
      pageDelivery: { destination: 'reports', visibility: 'private' },
    });
    let telegramCalls = 0;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      async sendText() { throw new Error('不应调用 sendText'); },
      fetch: (async (url, init) => {
        const href = String(url);
        if (href.startsWith('https://upload.example.test/')) {
          return new Response('', { status: 201 });
        }
        if (href.startsWith('https://reports.example.test/')) {
          return new Response(new Uint8Array(f.originalBytes).buffer, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        telegramCalls++;
        const body = JSON.parse(String(init?.body));
        rmSync(f.artifactPath);
        return Response.json({ ok: true, result: { message_id: 703, chat: { id: 123 }, text: body.text } });
      }) as typeof fetch,
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, false), (error: unknown) => {
      assert.ok(!(error instanceof DeliveryNotSentError));
      return true;
    });
    assert.equal(telegramCalls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');

    writeFileSync(f.artifactPath, f.originalBytes);
    const blocked = await deliverGoal(deps, f.goalId, false);
    assert.match(blocked, /不会重复发送/);
    assert.equal(telegramCalls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');
  }
});

test('文本通道边界：可证明未发出的前置拒绝记为 failed 可手工补发，其余未知/可能已发结果一律记为 unknown 禁止重发', async (t) => {
  const unsentCases: Array<{ label: string; result: { ok: false; reason: string; message: string } }> = [
    {
      label: 'target-unavailable',
      result: { ok: false, reason: 'target-unavailable', message: 'Telegram delivery aggregate target is unavailable.' },
    },
    {
      label: 'target-unauthorized',
      result: { ok: false, reason: 'target-unauthorized', message: 'Telegram delivery target is not authorized for this runtime.' },
    },
    {
      label: 'invalid-view',
      result: { ok: false, reason: 'invalid-view', message: 'Telegram delivery view text is empty.' },
    },
    {
      label: 'unbound runtime-unavailable',
      result: { ok: false, reason: 'runtime-unavailable', message: 'Telegram delivery runtime is unavailable in this Pi session.' },
    },
  ];

  for (const item of unsentCases) {
    const f = createAcceptedFixture(t);
    let calls = 0;
    let shouldFail = true;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      fetch: (async () => { throw new Error('不应调用 fetch'); }) as typeof fetch,
      async sendText() {
        calls++;
        if (shouldFail) return item.result;
        return { ok: true, value: { target: { chatId: 123 }, messageIds: [800 + calls] } };
      },
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, true), (error: unknown) => {
      assert.ok(error instanceof DeliveryNotSentError, `${item.label} 应归类为 DeliveryNotSentError`);
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed', `${item.label} 应记为 failed`);

    // 自动调用不重发，手工补发在通道恢复后成功
    assert.match(await deliverGoal(deps, f.goalId, true), /不会重复发送/);
    assert.equal(calls, 1);
    shouldFail = false;
    const reply = await deliverGoal(deps, f.goalId, false);
    assert.match(reply, /消息 ID/);
    assert.equal(calls, 2);
    assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered');
  }

  const unknownCases: Array<{
    label: string;
    sendText: () => ReturnType<GoalDeliveryTransport['sendText']>;
    expectUnknownError?: boolean;
  }> = [
    {
      label: 'commit-unknown',
      sendText: async () => ({ ok: false, reason: 'commit-unknown', message: 'Telegram delivery send may have committed before transport failed.' }),
      expectUnknownError: true,
    },
    {
      label: 'transport-failed',
      sendText: async () => ({ ok: false, reason: 'transport-failed', message: 'Telegram delivery send failed.' }),
      expectUnknownError: true,
    },
    {
      label: 'inactive-generation runtime-unavailable',
      // pi-telegram 在 sendMessage 成功后若 generation 失活也会返回该原因，绝不能按未发处理
      sendText: async () => ({ ok: false, reason: 'runtime-unavailable', message: 'Telegram delivery runtime generation is inactive.' }),
      expectUnknownError: true,
    },
    {
      label: 'pre-send reason with partial',
      sendText: async () => ({
        ok: false,
        reason: 'target-unavailable',
        message: 'partial already sent',
        partial: { target: { chatId: 123 }, messageIds: [1] },
      }),
      expectUnknownError: true,
    },
    {
      label: 'unrecognized reason',
      sendText: async () => ({ ok: false, reason: 'unknown-bridge-error', message: 'something failed' }),
      expectUnknownError: true,
    },
    {
      label: 'ok without messageIds',
      sendText: async () => ({ ok: true, value: { target: { chatId: 123 }, messageIds: [] } }),
      expectUnknownError: true,
    },
    {
      label: 'sendText throws raw error',
      sendText: async () => { throw new Error('socket hang up'); },
      expectUnknownError: false,
    },
  ];

  for (const item of unknownCases) {
    const f = createAcceptedFixture(t);
    let calls = 0;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      fetch: (async () => { throw new Error('不应调用 fetch'); }) as typeof fetch,
      async sendText() {
        calls++;
        return item.sendText();
      },
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, false), (error: unknown) => {
      assert.ok(!(error instanceof DeliveryNotSentError), `${item.label} 不得归类为 DeliveryNotSentError`);
      if (item.expectUnknownError) {
        assert.ok(error instanceof DeliveryOutcomeUnknownError, `${item.label} 应抛 DeliveryOutcomeUnknownError`);
      }
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown', `${item.label} 必须记为 unknown`);

    const blocked = await deliverGoal(deps, f.goalId, false);
    assert.match(blocked, /不会重复发送/, `${item.label} 必须拒绝手工补发`);
    assert.equal(calls, 1, `${item.label} 严禁二次调用发送函数`);
    assert.equal(readFileSync(f.artifactPath).length > 0, true);
  }
});

test('页面预检失败持久化为 failed 并阻止自动重试；恢复后仅手工补发成功，且未知上传保持独立只读对账', async (t) => {
  // 1) 修改已验收 HTML 后自动投递：必须记入 outbox failed；恢复后自动投递被拦截，手工补发才成功。
  {
    const f = createAcceptedFixture(t, {
      deliveryFileName: 'report.html',
      pageDelivery: { destination: 'reports', visibility: 'private' },
    });
    let pagePuts = 0;
    let telegramCalls = 0;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      async sendText() { throw new Error('不应调用 sendText'); },
      fetch: (async (url, init) => {
        const href = String(url);
        if (href.startsWith('https://upload.example.test/')) {
          pagePuts++;
          return new Response('', { status: 201 });
        }
        if (href.startsWith('https://reports.example.test/')) {
          return new Response(new Uint8Array(f.originalBytes).buffer, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        telegramCalls++;
        const body = JSON.parse(String(init?.body));
        return Response.json({ ok: true, result: { message_id: 801, chat: { id: 123 }, text: body.text } });
      }) as typeof fetch,
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };

    writeFileSync(f.artifactPath, '<html><body>tampered</body></html>');
    await assert.rejects(deliverGoal(deps, f.goalId, true), DeliveryNotSentError);
    assert.equal(pagePuts, 0);
    assert.equal(telegramCalls, 0);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed', '页面预检失败必须持久化为 failed');

    // 恢复原 HTML 后再次自动投递：受手工重试门禁约束，不得自动补发。
    writeFileSync(f.artifactPath, f.originalBytes);
    const autoBlocked = await deliverGoal(deps, f.goalId, true);
    assert.match(autoBlocked, /不会重复发送/);
    assert.equal(pagePuts, 0);
    assert.equal(telegramCalls, 0);

    // 人工 /delivergoal（automatic = false）才允许补发并成功送达。
    const reply = await deliverGoal(deps, f.goalId, false);
    assert.match(reply, /消息 ID：801/);
    assert.equal(pagePuts, 1);
    assert.equal(telegramCalls, 1);
    assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered');
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'success');
  }

  // 2) 页面上传回执未知：page_publications 记为 unknown、outbox 记为 failed；手工补发只读对账不重传 PUT 并送达链接。
  {
    const f = createAcceptedFixture(t, {
      deliveryFileName: 'report.html',
      pageDelivery: { destination: 'reports', visibility: 'private' },
    });
    let pagePuts = 0;
    let pageGets = 0;
    let telegramCalls = 0;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      async sendText() { throw new Error('不应调用 sendText'); },
      fetch: (async (url, init) => {
        const href = String(url);
        if (href.startsWith('https://upload.example.test/')) {
          pagePuts++;
          throw new Error('simulated PUT timeout');
        }
        if (href.startsWith('https://reports.example.test/')) {
          pageGets++;
          return new Response(new Uint8Array(f.originalBytes).buffer, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        telegramCalls++;
        const body = JSON.parse(String(init?.body));
        return Response.json({ ok: true, result: { message_id: 802, chat: { id: 123 }, text: body.text } });
      }) as typeof fetch,
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };

    await assert.rejects(deliverGoal(deps, f.goalId, true), (error: unknown) => {
      assert.ok(error instanceof DeliveryNotSentError);
      assert.match(error.message, /上传回执未知/);
      return true;
    });
    assert.equal(pagePuts, 1);
    assert.equal(telegramCalls, 0);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed');

    // 手工补发：outbox 从 failed 恢复，页面账本维持 unknown 只走 GET 对账，严禁第二次 PUT。
    const reply = await deliverGoal(deps, f.goalId, false);
    assert.match(reply, /消息 ID：802/);
    assert.equal(pagePuts, 1, '未知上传只读对账，不得重复 PUT');
    assert.equal(pageGets, 1);
    assert.equal(telegramCalls, 1);
    assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered');
  }
});

test('阶段防线故障注入：收到有效 Telegram 回执后即使 confirmDeliveryAsync 抛出 DeliveryNotSentError 仍强制落 unknown 禁止重发', async (t) => {
  const modes: Array<{
    name: string;
    options: { deliveryFileName?: string; pageDelivery?: { destination: string; visibility: 'private' | 'public' } };
  }> = [
    { name: 'text', options: {} },
    { name: 'document', options: { deliveryFileName: 'report.md' } },
    { name: 'page', options: { deliveryFileName: 'report.html', pageDelivery: { destination: 'reports', visibility: 'private' } } },
  ];

  for (const mode of modes) {
    const f = createAcceptedFixture(t, mode.options);
    let telegramCalls = 0;
    f.delivery.confirmDeliveryAsync = (async () => {
      throw new DeliveryNotSentError('fault-injected DeliveryNotSentError in confirm stage', 'injected');
    }) as typeof f.delivery.confirmDeliveryAsync;

    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      async sendText() {
        telegramCalls++;
        return { ok: true, value: { target: { chatId: 123 }, messageIds: [811] } };
      },
      fetch: (async (url, init) => {
        const href = String(url);
        if (href.startsWith('https://upload.example.test/')) return new Response('', { status: 201 });
        if (href.startsWith('https://reports.example.test/')) {
          return new Response(new Uint8Array(f.originalBytes).buffer, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        telegramCalls++;
        if (mode.name === 'page') {
          const body = JSON.parse(String(init?.body));
          return Response.json({ ok: true, result: { message_id: 812, chat: { id: 123 }, text: body.text } });
        }
        return Response.json({
          ok: true,
          result: {
            message_id: 813,
            chat: { id: 123 },
            document: { file_name: 'report.md', file_size: f.originalBytes.length },
          },
        });
      }) as typeof fetch,
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };

    await assert.rejects(deliverGoal(deps, f.goalId, false), (error: unknown) => {
      assert.ok(error instanceof DeliveryOutcomeUnknownError, `${mode.name} 确认阶段异常必须收口为 DeliveryOutcomeUnknownError`);
      assert.ok(!(error instanceof DeliveryNotSentError));
      return true;
    });
    assert.equal(telegramCalls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown', `${mode.name} 发网后确认异常必须落 unknown`);

    const blocked = await deliverGoal(deps, f.goalId, false);
    assert.match(blocked, /不会重复发送/);
    assert.equal(telegramCalls, 1, `${mode.name} 手工补发必须被拒绝，累计发送次数严格为 1`);
  }
});

test('恢复边界 1：页面 PUT 在途进程退出，重启并超过租约后仍可只读 GET 对账并送达', async (t) => {
  const f = createAcceptedFixture(t, {
    deliveryFileName: 'report.html',
    pageDelivery: { destination: 'reports', visibility: 'private' },
  });
  const crashedDb = join(f.root, 'crashed-state.db');
  let initialPuts = 0;
  let releasePut!: () => void;
  let firstAttempt!: Promise<unknown>;
  const putStarted = new Promise<void>((resolve) => {
    const firstTransport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      async sendText() { throw new Error('不应调用 sendText'); },
      fetch: (async (url) => {
        if (String(url).startsWith('https://upload.example.test/')) {
          initialPuts++;
          // 在 PUT 在途、catch 尚未执行时连同 WAL 拍下数据库快照模拟进程骤停。
          for (const suffix of ['', '-wal', '-shm']) {
            if (existsSync(`${f.dbPath}${suffix}`)) copyFileSync(`${f.dbPath}${suffix}`, `${crashedDb}${suffix}`);
          }
          resolve();
          await new Promise<void>((r) => { releasePut = r; });
          throw new Error('original process aborted');
        }
        throw new Error('不应在崩溃前进入后续请求');
      }) as typeof fetch,
    };
    firstAttempt = deliverGoal({ delivery: f.delivery, goalEvents: f.goalEvents, transport: firstTransport }, f.goalId, true).catch(() => undefined);
  });
  await putStarted;
  assert.equal(initialPuts, 1);

  // 用崩溃时刻的独立数据库副本重启实例，且时间推进超过 60s 租约。
  const recoveredDelivery = new DeliveryProtocol(crashedDb);
  const recoveredEvents = new GoalEvents(crashedDb);
  const recoveredPubInspect = new PagePublications(crashedDb);
  try {
    assert.equal(recoveredPubInspect.get(f.goalId, f.runId)?.state, 'intent', '崩溃快照应保留页面 intent 状态');
    assert.equal(recoveredEvents.status(f.goalId)[0]?.state, 'pending', 'PUT 在途崩溃时 Telegram outbox 不得进入 sending/unknown');

    let recoveredPuts = 0;
    let recoveredGets = 0;
    let telegramCalls = 0;
    const futureClock = () => Date.now() + 120_000;
    const recoveredTransport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: crashedDb,
      async sendText() { throw new Error('不应调用 sendText'); },
      fetch: (async (url, init) => {
        const href = String(url);
        if (href.startsWith('https://upload.example.test/')) {
          recoveredPuts++;
          return new Response('', { status: 201 });
        }
        if (href.startsWith('https://reports.example.test/')) {
          recoveredGets++;
          return new Response(new Uint8Array(f.originalBytes).buffer, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        telegramCalls++;
        const body = JSON.parse(String(init?.body));
        return Response.json({ ok: true, result: { message_id: 921, chat: { id: 123 }, text: body.text } });
      }) as typeof fetch,
    };
    const recoveredDeps: GoalDeliveryDeps = {
      delivery: recoveredDelivery,
      goalEvents: recoveredEvents,
      transport: recoveredTransport,
      now: futureClock,
    };

    const reply = await deliverGoal(recoveredDeps, f.goalId, false);
    assert.match(reply, /消息 ID：921/);
    assert.equal(recoveredPuts, 0, '重启后只读 GET 对账，不得重发 PUT');
    assert.equal(recoveredGets, 1, '重启后必须执行 GET 对账');
    assert.equal(telegramCalls, 1);
    assert.equal(recoveredDelivery.getGoal(f.goalId).status, 'delivered');
    assert.equal(recoveredEvents.status(f.goalId)[0]?.state, 'success');

    const secondReply = await deliverGoal(recoveredDeps, f.goalId, false);
    assert.match(secondReply, /已经送达/);
    assert.equal(telegramCalls, 1);
  } finally {
    releasePut?.();
    await firstAttempt;
    recoveredPubInspect.close();
    recoveredEvents.close();
    recoveredDelivery.close();
  }
});

test('恢复边界 2：页面 GET 期间超过租约且另一调用并发领取，不重复发网且目标与 outbox 状态一致', async (t) => {
  const f = createAcceptedFixture(t, {
    deliveryFileName: 'report.html',
    pageDelivery: { destination: 'reports', visibility: 'private' },
  });
  let clockNow = Date.now();
  let pagePuts = 0;
  let pageGets = 0;
  let telegramCalls = 0;
  let releaseFirstGet!: () => void;
  let markFirstGetEntered!: () => void;
  const firstGetEntered = new Promise<void>((resolve) => { markFirstGetEntered = resolve; });

  const transport: GoalDeliveryTransport = {
    agentDir: f.root,
    publicationDb: f.dbPath,
    async sendText() { throw new Error('不应调用 sendText'); },
    fetch: (async (url, init) => {
      const href = String(url);
      if (href.startsWith('https://upload.example.test/')) {
        pagePuts++;
        return new Response('', { status: 201 });
      }
      if (href.startsWith('https://reports.example.test/')) {
        pageGets++;
        if (pageGets === 1) {
          markFirstGetEntered();
          await new Promise<void>((resolve) => { releaseFirstGet = resolve; });
        }
        return new Response(new Uint8Array(f.originalBytes).buffer, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      telegramCalls++;
      const body = JSON.parse(String(init?.body));
      return Response.json({ ok: true, result: { message_id: 922, chat: { id: 123 }, text: body.text } });
    }) as typeof fetch,
  };
  const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport, now: () => clockNow };

  const firstAttempt = deliverGoal(deps, f.goalId, false);
  await firstGetEntered;
  // 模拟页面 GET 耗时超过 60s 租约，并发触发第二次投递。
  clockNow += 120_000;
  const secondAttempt = deliverGoal(deps, f.goalId, false);
  releaseFirstGet();
  const [r1, r2] = await Promise.all([firstAttempt, secondAttempt]);

  assert.equal(pagePuts, 1, '并发下仍只能执行 1 次 PUT');
  assert.equal(telegramCalls, 1, '并发下严禁重复发送 Telegram 链接');
  assert.ok([r1, r2].some(r => /消息 ID：922/.test(r)));
  assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered');
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'success', 'delivered 时 outbox 必须同为 success，不得矛盾为 unknown');
});

test('恢复边界 3：页面发布器数据库初始化失败记为 failed，修复后手工补发成功', async (t) => {
  const f = createAcceptedFixture(t, {
    deliveryFileName: 'report.html',
    pageDelivery: { destination: 'reports', visibility: 'private' },
  });
  const unopenableDir = join(f.root, 'cannot-open-sqlite-dir');
  mkdirSync(unopenableDir, { recursive: true });
  let pagePuts = 0;
  let pageGets = 0;
  let telegramCalls = 0;

  const transport: GoalDeliveryTransport = {
    agentDir: f.root,
    publicationDb: unopenableDir,
    async sendText() { throw new Error('不应调用 sendText'); },
    fetch: (async (url, init) => {
      const href = String(url);
      if (href.startsWith('https://upload.example.test/')) {
        pagePuts++;
        return new Response('', { status: 201 });
      }
      if (href.startsWith('https://reports.example.test/')) {
        pageGets++;
        return new Response(new Uint8Array(f.originalBytes).buffer, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      telegramCalls++;
      const body = JSON.parse(String(init?.body));
      return Response.json({ ok: true, result: { message_id: 923, chat: { id: 123 }, text: body.text } });
    }) as typeof fetch,
  };
  const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };

  await assert.rejects(deliverGoal(deps, f.goalId, true), DeliveryNotSentError);
  assert.equal(pagePuts, 0);
  assert.equal(pageGets, 0);
  assert.equal(telegramCalls, 0);
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed', '页面数据库初始化失败应记为 failed 而非 unknown');

  // 修复发布数据库路径：自动投递受手工门禁拦截，手工补发应成功送达。
  transport.publicationDb = f.dbPath;
  assert.match(await deliverGoal(deps, f.goalId, true), /不会重复发送/);
  const reply = await deliverGoal(deps, f.goalId, false);
  assert.match(reply, /消息 ID：923/);
  assert.equal(pagePuts, 1);
  assert.equal(pageGets, 1);
  assert.equal(telegramCalls, 1);
  assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered');
  assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'success');
});

test('恢复边界 4：Telegram 成功回执迟到（发网期间租约到期且并发探测标为 unknown），确认送达后两套状态保持一致', async (t) => {
  // 1) 迟到有效回执且确认送达成功：delivery_goals=delivered 且 goal_outbox 从 unknown 收敛为 success，严禁二次发送。
  {
    const f = createAcceptedFixture(t);
    let clockNow = Date.now();
    let sendCalls = 0;
    let releaseSend!: () => void;
    let markSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => { markSendStarted = resolve; });

    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      fetch: (async () => { throw new Error('不应调用 fetch'); }) as typeof fetch,
      async sendText() {
        sendCalls++;
        markSendStarted();
        await new Promise<void>((resolve) => { releaseSend = resolve; });
        return { ok: true, value: { target: { chatId: 123 }, messageIds: [924] } };
      },
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport, now: () => clockNow };

    const firstAttempt = deliverGoal(deps, f.goalId, false);
    await sendStarted;
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'sending');

    // 发网在途超过 60s 租约，并发调用探测到过期 sending 后转为 unknown 且不重复发网。
    clockNow += 120_000;
    const concurrentBlocked = await deliverGoal(deps, f.goalId, false);
    assert.match(concurrentBlocked, /不会重复发送/);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');
    assert.equal(sendCalls, 1);

    // 迟到的有效回执返回：确认送达落库后，outbox 凭同一 claim.token 收敛为 success，两账本一致。
    releaseSend();
    const reply = await firstAttempt;
    assert.match(reply, /消息 ID：924/);
    assert.equal(sendCalls, 1);
    assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered');
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'success');
  }

  // 2) 迟到回执但确认阶段产物漂移失败：目标保持 accepted、outbox 保持 unknown，手工补发仍被拒绝。
  {
    const f = createAcceptedFixture(t);
    let clockNow = Date.now();
    let sendCalls = 0;
    let releaseSend!: () => void;
    let markSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => { markSendStarted = resolve; });

    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      fetch: (async () => { throw new Error('不应调用 fetch'); }) as typeof fetch,
      async sendText() {
        sendCalls++;
        markSendStarted();
        await new Promise<void>((resolve) => { releaseSend = resolve; });
        writeFileSync(f.artifactPath, '# 迟到回执期间被改动\n');
        return { ok: true, value: { target: { chatId: 123 }, messageIds: [925] } };
      },
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport, now: () => clockNow };

    const firstAttempt = deliverGoal(deps, f.goalId, false);
    await sendStarted;
    clockNow += 120_000;
    assert.match(await deliverGoal(deps, f.goalId, false), /不会重复发送/);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');

    releaseSend();
    await assert.rejects(firstAttempt, DeliveryOutcomeUnknownError);
    assert.equal(sendCalls, 1);
    assert.equal(f.delivery.getGoal(f.goalId).status, 'accepted');
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');
    writeFileSync(f.artifactPath, f.originalBytes);
    assert.match(await deliverGoal(deps, f.goalId, false), /不会重复发送/);
    assert.equal(sendCalls, 1);
  }
});
