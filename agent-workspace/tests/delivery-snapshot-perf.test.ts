import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DeliveryNotSentError } from '../src/delivery-contract.mjs';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { deliverGoal, type GoalDeliveryDeps, type GoalDeliveryTransport } from '../src/goal-delivery.ts';
import { GoalEvents } from '../src/goal-events.ts';
import { renderMobileReport } from '../src/mobile-report.mjs';
import { PagePublications, type PageDestination } from '../src/page-publication.ts';

function createGitGoalFixture(
  t: test.TestContext,
  options: {
    deliveryFileName?: string;
    pageDelivery?: { destination: string; visibility: 'private' | 'public' };
    accept?: boolean;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'delivery-snapshot-perf-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  execFileSync('git', ['init'], { cwd: workspace, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace, stdio: 'pipe' });
  const trackedFile = join(workspace, 'tracked.ts');
  writeFileSync(join(workspace, '.gitignore'), 'acceptance-reports/\n');
  writeFileSync(trackedFile, 'export const v = 1;\n');
  execFileSync('git', ['add', '.gitignore', 'tracked.ts'], { cwd: workspace, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'pipe' });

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

  const goal = delivery.createGoal({
    title: 'Wave2 性能与事务锁边界测试',
    instruction: '验证异步快照核验与写锁分离',
    acceptance: [{ text: '产物完整且源码快照一致' }],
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
    : Buffer.from('# 交付报告\n\n内容一致\n');
  writeFileSync(artifactPath, originalBytes);

  delivery.submitRun(goal.id, runId, { summary: '产物已生成', artifacts: [artifactPath] });
  if (options.accept !== false) {
    delivery.recordAcceptanceForFixture(goal.id, true, '已核验产物', runId);
  }

  t.after(() => {
    goalEvents.close();
    delivery.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  return { root, workspace, dbPath, delivery, goalEvents, goalId: goal.id, runId, artifactPath, originalBytes, trackedFile };
}

test('assertArtifactsAsync 与 assertArtifacts 报错语义与成功路径完全等价', async (t) => {
  const f = createGitGoalFixture(t);

  // 1) 正常状态双双通过
  f.delivery.assertArtifacts(f.goalId);
  await f.delivery.assertArtifactsAsync(f.goalId);

  // 2) 源码快照变化 → 两者均抛相同错误且均非 DeliveryNotSentError
  writeFileSync(f.trackedFile, 'export const v = 2;\n');
  assert.throws(() => f.delivery.assertArtifacts(f.goalId), /源码快照变化/);
  await assert.rejects(() => f.delivery.assertArtifactsAsync(f.goalId), (err: unknown) => {
    assert.ok(!(err instanceof DeliveryNotSentError));
    assert.match(String(err), /源码快照变化/);
    return true;
  });
  writeFileSync(f.trackedFile, 'export const v = 1;\n');

  // 3) 产物内容变化 → 两者均抛产物变化
  writeFileSync(f.artifactPath, '# 篡改\n');
  assert.throws(() => f.delivery.assertArtifacts(f.goalId), /产物变化/);
  await assert.rejects(() => f.delivery.assertArtifactsAsync(f.goalId), (err: unknown) => {
    assert.ok(!(err instanceof DeliveryNotSentError));
    assert.match(String(err), /产物变化/);
    return true;
  });

  // 4) 产物缺失 → 两者均抛 ENOENT
  rmSync(f.artifactPath);
  assert.throws(() => f.delivery.assertArtifacts(f.goalId), /ENOENT/);
  await assert.rejects(() => f.delivery.assertArtifactsAsync(f.goalId), /ENOENT/);

  // 5) 产物路径被替换为目录 → 两者均抛产物必须是文件
  mkdirSync(f.artifactPath, { recursive: true });
  assert.throws(() => f.delivery.assertArtifacts(f.goalId), /产物必须是文件/);
  await assert.rejects(() => f.delivery.assertArtifactsAsync(f.goalId), /产物必须是文件/);
});

test('deliverGoal（文本/文件/页面）全程走异步核验、合并紧邻重复扫描并保留跨网络核验；独立调用 PagePublications.ensure 仍执行异步核验', async (t) => {
  const modes: Array<{
    name: string;
    expectedAsyncChecks: number;
    options: { deliveryFileName?: string; pageDelivery?: { destination: string; visibility: 'private' | 'public' } };
  }> = [
    // 文本/文件：发网前 1 次 + 确认送达前 1 次（共 2 次，无同步阻塞）。
    { name: 'text', expectedAsyncChecks: 2, options: {} },
    { name: 'document', expectedAsyncChecks: 2, options: { deliveryFileName: 'report.md' } },
    // 页面：上传前 1 次（跳过紧邻 PagePublications.ensure 内的重复扫描）+ 上传回读后发链接前 1 次 + 确认送达前 1 次（共 3 次，较原先 4 次同步扫描去除了无异步间隙的重复核验）。
    { name: 'page', expectedAsyncChecks: 3, options: { deliveryFileName: 'report.html', pageDelivery: { destination: 'reports', visibility: 'private' } } },
  ];

  for (const mode of modes) {
    const f = createGitGoalFixture(t, mode.options);
    let syncArtifactChecks = 0;
    let asyncArtifactChecks = 0;

    const origSync = f.delivery.assertArtifacts.bind(f.delivery);
    const origAsync = f.delivery.assertArtifactsAsync.bind(f.delivery);
    f.delivery.assertArtifacts = ((goalId: string) => {
      syncArtifactChecks++;
      return origSync(goalId);
    }) as typeof f.delivery.assertArtifacts;
    f.delivery.assertArtifactsAsync = (async (goalId: string) => {
      asyncArtifactChecks++;
      return origAsync(goalId);
    }) as typeof f.delivery.assertArtifactsAsync;

    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      async sendText() {
        return { ok: true, value: { target: { chatId: 123 }, messageIds: [901] } };
      },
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
        if (mode.name === 'page') {
          const body = JSON.parse(String(init?.body));
          return Response.json({ ok: true, result: { message_id: 902, chat: { id: 123 }, text: body.text } });
        }
        return Response.json({
          ok: true,
          result: {
            message_id: 903,
            chat: { id: 123 },
            document: { file_name: 'report.md', file_size: f.originalBytes.length },
          },
        });
      }) as typeof fetch,
    };

    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await deliverGoal(deps, f.goalId, false);
    assert.equal(f.delivery.getGoal(f.goalId).status, 'delivered', `${mode.name} 应送达`);
    assert.equal(syncArtifactChecks, 0, `${mode.name} 投递路径不应触发同步 assertArtifacts`);
    assert.equal(asyncArtifactChecks, mode.expectedAsyncChecks, `${mode.name} 异步核验次数应匹配跨网络边界`);
  }

  // 独立调用 PagePublications.ensure（不经 deliverGoal）仍须执行异步全仓快照核验。
  {
    const f = createGitGoalFixture(t, {
      deliveryFileName: 'report.html',
      pageDelivery: { destination: 'reports', visibility: 'private' },
    });
    let asyncCalls = 0;
    const origAsync = f.delivery.assertArtifactsAsync.bind(f.delivery);
    f.delivery.assertArtifactsAsync = (async (goalId: string) => {
      asyncCalls++;
      return origAsync(goalId);
    }) as typeof f.delivery.assertArtifactsAsync;

    const target: PageDestination = {
      destination: 'reports',
      visibility: 'private',
      authorized: true,
      uploadBaseUrl: 'https://upload.example.test/reports/',
      viewBaseUrl: 'https://reports.example.test/reports/',
    };
    const artifact = f.delivery.getActiveRunEvidence(f.goalId).artifacts[0];
    const publisher = new PagePublications(f.dbPath, (async (url) => {
      if (String(url).startsWith('https://upload.example.test/')) return new Response('', { status: 201 });
      return new Response(new Uint8Array(f.originalBytes).buffer, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }) as typeof fetch);
    try {
      const pub = await publisher.ensure(f.delivery, f.goalId, f.runId, artifact, target);
      assert.equal(pub.state, 'verified');
      assert.equal(asyncCalls, 1);
    } finally {
      publisher.close();
    }
  }
});

test('跨网络等待期间工作区源码漂移：文本/文件确认阶段拦截落 unknown，页面上传回读期间漂移阻止发 Telegram 链接', async (t) => {
  // 1) 文本发送期间修改源码：发网已发生，confirmDeliveryAsync 必须拦截并落 unknown，禁止重发。
  {
    const f = createGitGoalFixture(t);
    let sendCalls = 0;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      fetch: (async () => { throw new Error('不应调用 fetch'); }) as typeof fetch,
      async sendText() {
        sendCalls++;
        writeFileSync(f.trackedFile, 'export const v = "drifted-during-text-send";\n');
        return { ok: true, value: { target: { chatId: 123 }, messageIds: [911] } };
      },
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, false), (err: unknown) => {
      assert.ok(!(err instanceof DeliveryNotSentError));
      assert.match(String(err), /源码快照变化/);
      return true;
    });
    assert.equal(sendCalls, 1);
    assert.equal(f.delivery.getGoal(f.goalId).status, 'accepted');
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');
    // 即使恢复源码，已发网的 unknown 绝不可补发。
    writeFileSync(f.trackedFile, 'export const v = 1;\n');
    assert.match(await deliverGoal(deps, f.goalId, false), /不会重复发送/);
    assert.equal(sendCalls, 1);
  }

  // 2) 文件发送期间修改源码：confirmDeliveryAsync 必须拦截并落 unknown，禁止重发。
  {
    const f = createGitGoalFixture(t, { deliveryFileName: 'report.md' });
    let uploadCalls = 0;
    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      async sendText() { throw new Error('不应调用 sendText'); },
      fetch: (async () => {
        uploadCalls++;
        writeFileSync(f.trackedFile, 'export const v = "drifted-during-doc-send";\n');
        return Response.json({
          ok: true,
          result: {
            message_id: 912,
            chat: { id: 123 },
            document: { file_name: 'report.md', file_size: f.originalBytes.length },
          },
        });
      }) as typeof fetch,
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, false), (err: unknown) => {
      assert.ok(!(err instanceof DeliveryNotSentError));
      assert.match(String(err), /源码快照变化/);
      return true;
    });
    assert.equal(uploadCalls, 1);
    assert.equal(f.delivery.getGoal(f.goalId).status, 'accepted');
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');
    writeFileSync(f.trackedFile, 'export const v = 1;\n');
    assert.match(await deliverGoal(deps, f.goalId, false), /不会重复发送/);
    assert.equal(uploadCalls, 1);
  }

  // 3) 页面上传完成、回读期间修改源码：必须在发 Telegram 链接前拦截，0 次 Telegram 发送并记为 failed。
  {
    const f = createGitGoalFixture(t, {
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
          // 模拟页面上传完成、回读期间源码发生漂移。
          writeFileSync(f.trackedFile, 'export const v = "drifted-during-page-readback";\n');
          return new Response(new Uint8Array(f.originalBytes).buffer, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        telegramCalls++;
        const body = JSON.parse(String(init?.body));
        return Response.json({ ok: true, result: { message_id: 913, chat: { id: 123 }, text: body.text } });
      }) as typeof fetch,
    };
    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, true), (err: unknown) => {
      assert.ok(err instanceof DeliveryNotSentError, '尚未发送 Telegram 链接，应归类为 DeliveryNotSentError');
      assert.match(err.message, /源码快照变化/);
      return true;
    });
    assert.equal(pagePuts, 1);
    assert.equal(telegramCalls, 0, '源码已漂移，不得发送 Telegram 链接');
    assert.equal(f.delivery.getGoal(f.goalId).status, 'accepted');
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'failed');
  }
});

test('DeliveryProtocol 各写操作在执行 assertArtifacts 时不持有 SQLite BEGIN IMMEDIATE 写锁，且拒绝事务外并发变更', async (t) => {
  const f = createGitGoalFixture(t, { accept: false });
  const probeDb = new DatabaseSync(f.dbPath);
  probeDb.exec('PRAGMA busy_timeout = 0;');
  try {
    let lockFreeProbes = 0;
    let concurrentMutator: (() => void) | null = null;
    const origSync = f.delivery.assertArtifacts.bind(f.delivery);
    const origAsync = f.delivery.assertArtifactsAsync.bind(f.delivery);

    const probeWriteLockFree = () => {
      // 若外层仍持有 BEGIN IMMEDIATE 写锁，busy_timeout=0 的第二连接将立刻抛 SQLITE_BUSY。
      probeDb.exec('BEGIN IMMEDIATE; ROLLBACK;');
      lockFreeProbes++;
      if (concurrentMutator) {
        const fn = concurrentMutator;
        concurrentMutator = null;
        fn();
      }
    };

    f.delivery.assertArtifacts = ((goalId: string) => {
      probeWriteLockFree();
      return origSync(goalId);
    }) as typeof f.delivery.assertArtifacts;
    f.delivery.assertArtifactsAsync = (async (goalId: string) => {
      probeWriteLockFree();
      return origAsync(goalId);
    }) as typeof f.delivery.assertArtifactsAsync;

    // 1) recordAcceptanceForFixture 在写锁外执行 assertArtifacts
    f.delivery.recordAcceptanceForFixture(f.goalId, true, '无锁核验通过', f.runId);
    assert.equal(lockFreeProbes, 1);

    // 2) confirmDelivery 在 assertArtifacts 期间若发生并发状态变更，进入写事务时必须拒绝
    concurrentMutator = () => {
      probeDb.prepare("UPDATE delivery_goals SET status='cancelled' WHERE id=?").run(f.goalId);
    };
    assert.throws(
      () => f.delivery.confirmDelivery(f.goalId, { channel: 'telegram', target: '123', messageId: '1' }),
      /只有验收通过的目标才能确认送达/,
    );
    assert.equal(lockFreeProbes, 2);
    // 恢复状态后 confirmDeliveryAsync 也同样在无写锁下完成核验并落库
    probeDb.prepare("UPDATE delivery_goals SET status='accepted' WHERE id=?").run(f.goalId);
    const delivered = await f.delivery.confirmDeliveryAsync(f.goalId, { channel: 'telegram', target: '123', messageId: '2' });
    assert.equal(delivered.status, 'delivered');
    assert.equal(lockFreeProbes, 3);

    // 3) beginMainReview / submitMainReview / retryMainReview 均在写锁外执行 assertArtifacts，且 submitMainReview 不再重复双扫
    const stateRoot = join(f.root, 'review-state');
    const owner = { sessionId: 'sess-1', generation: 'gen-1' };
    const goal2 = f.delivery.createGoal({
      title: '主验收无写锁测试',
      instruction: '验证主验收写锁分离',
      acceptance: [{ text: '产物有效' }],
    });
    const started2 = f.delivery.startRun(goal2.id, 'pi-runner', f.workspace);
    const runId2 = started2.activeRunId!;
    const runDir2 = join(stateRoot, goal2.id, runId2);
    const runner = new EvidenceRunner({
      file: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/finite-worker.mjs', import.meta.url)), 'ok'],
    });
    const receipt = await runner.run({
      dir: runDir2,
      cwd: f.workspace,
      taskId: goal2.id,
      runId: runId2,
      phase: 'coder',
      prompt: 'create output',
      timeoutMs: 10_000,
    });
    f.delivery.submitRun(goal2.id, runId2, {
      runnerReceipt: join(runDir2, 'result.json'),
      summary: receipt.business.summary,
      artifacts: receipt.artifacts.map(a => a.path),
      checks: receipt.business.checks,
    });

    // 3a) beginMainReview 写锁外核验
    const beforeBegin = lockFreeProbes;
    const claim = f.delivery.beginMainReview(goal2.id, runId2, owner, stateRoot);
    assert.equal(lockFreeProbes - beforeBegin, 1, 'beginMainReview 应在写锁外执行 1 次 assertArtifacts');

    // 3b) submitMainReview(unknown) 写锁外核验且只扫描 1 次（不再在 #applyVerification 中双扫）
    const logFile = join(f.root, 'review.log');
    writeFileSync(logFile, '检查证据：待进一步核实');
    const beforeUnknownSubmit = lockFreeProbes;
    f.delivery.submitMainReview(claim.token, {
      goalId: goal2.id,
      runId: runId2,
      policyVersion: claim.policyVersion,
      standardsVersion: claim.standardsVersion,
      artifactHash: claim.artifactHash,
      items: claim.criteria.map(c => ({
        id: c.id!,
        status: 'unknown',
        method: '核查',
        summary: '待核对',
        references: [logFile],
      })),
    }, owner);
    assert.equal(lockFreeProbes - beforeUnknownSubmit, 1, 'submitMainReview(unknown) 应在写锁外执行 1 次 assertArtifacts');

    // 3c) retryMainReview 写锁外核验
    const beforeRetry = lockFreeProbes;
    f.delivery.retryMainReview(goal2.id, '重新核查');
    assert.equal(lockFreeProbes - beforeRetry, 1, 'retryMainReview 应在写锁外执行 1 次 assertArtifacts');

    // 3d) 重新领取后 submitMainReview(passed) 在写锁外只核验 1 次，且不进入 #applyVerification 重复扫描
    const claim2 = f.delivery.beginMainReview(goal2.id, runId2, owner, stateRoot);
    const beforePassSubmit = lockFreeProbes;
    const verdict = f.delivery.mainReviewVerdict(claim2.token, true, logFile);
    const accepted2 = f.delivery.submitMainReview(claim2.token, verdict, owner);
    assert.equal(accepted2.status, 'accepted');
    assert.equal(lockFreeProbes - beforePassSubmit, 1, 'submitMainReview(passed) 应在写锁外仅执行 1 次 assertArtifacts');
  } finally {
    probeDb.close();
  }
});

test('发网后 confirmDeliveryAsync 遇到并发状态变更时仍记为 unknown，绝不转为 DeliveryNotSentError', async (t) => {
  const f = createGitGoalFixture(t);
  const probeDb = new DatabaseSync(f.dbPath);
  try {
    let sendCalls = 0;

    const transport: GoalDeliveryTransport = {
      agentDir: f.root,
      publicationDb: f.dbPath,
      fetch: (async () => { throw new Error('不应调用 fetch'); }) as typeof fetch,
      async sendText() {
        sendCalls++;
        // 模拟发网成功后、confirmDeliveryAsync 落库前，另一路径并发改写了目标状态。
        probeDb.prepare("UPDATE delivery_goals SET status='cancelled' WHERE id=?").run(f.goalId);
        return { ok: true, value: { target: { chatId: 123 }, messageIds: [999] } };
      },
    };

    const deps: GoalDeliveryDeps = { delivery: f.delivery, goalEvents: f.goalEvents, transport };
    await assert.rejects(deliverGoal(deps, f.goalId, false), (err: unknown) => {
      assert.ok(!(err instanceof DeliveryNotSentError), '发网后 confirmDeliveryAsync 抛错绝不能归类为 DeliveryNotSentError');
      return true;
    });
    assert.equal(sendCalls, 1);
    assert.equal(f.goalEvents.status(f.goalId)[0]?.state, 'unknown');

    // 恢复状态后手工补发仍被拒绝，防止重复发网。
    probeDb.prepare("UPDATE delivery_goals SET status='accepted' WHERE id=?").run(f.goalId);
    const blocked = await deliverGoal(deps, f.goalId, false);
    assert.match(blocked, /不会重复发送/);
    assert.equal(sendCalls, 1);
  } finally {
    probeDb.close();
  }
});
