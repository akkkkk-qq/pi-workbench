import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatCapabilitySummary,
  probeComputerUseCapabilities,
  recommendComputerUseRoute,
} from '../src/computer-use-capabilities.ts';
import { detectImageFormat, recordVisualQa } from '../src/visual-qa.ts';
import {
  evaluateServiceAccountAlerts,
  ServiceAccountMonitor,
} from '../src/service-account-monitor.ts';
import { ExternalEventStore } from '../src/external-events.ts';
import { createExternalEventHandlers, EXTERNAL_EVENT_TYPES } from '../src/external-event-handlers.ts';
import { ExternalEventDispatcher } from '../src/external-event-dispatcher.ts';
import { startWebhookIngress } from '../src/webhook-ingress.ts';
import { RelayInbox } from '../src/relay-inbox.ts';
import { createEdgeWebhookHandler } from '../templates/cloudflare-webhook-edge/worker.mjs';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'work-pi-cu-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** 最小合法 1x1 PNG 字节，用于隔离验证文件头和哈希。 */
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

test('运行时能力探测与确定性入口路由不泄露任何凭据明文', () => withTempDir(dir => {
  const agentDir = join(dir, 'agent');
  const homeDir = join(dir, 'home');
  mkdirSync(join(agentDir, 'credentials'), { recursive: true });
  mkdirSync(join(agentDir, 'skills', 'web-research'), { recursive: true });
  mkdirSync(join(agentDir, 'skills', 'visual-qa'), { recursive: true });
  mkdirSync(join(agentDir, 'skills', 'agent-identity-auth'), { recursive: true });
  mkdirSync(join(agentDir, 'skills', 'publish-artifact'), { recursive: true });
  mkdirSync(join(homeDir, '.agents', 'skills', 'ego-browser'), { recursive: true });

  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'magpie',
    defaultModel: 'workbuddy/deepseek-v4.1-flash',
  }));
  writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      exa: { url: 'https://mcp.exa.ai/mcp' },
      'cloudflare-api': { url: 'https://mcp.cloudflare.com/mcp' },
    },
  }));
  writeFileSync(join(agentDir, 'mcp-auth.json'), JSON.stringify({
    'mcp__cloudflare_api|https://mcp.cloudflare.com/mcp': {
      serverUrl: 'https://mcp.cloudflare.com/mcp',
      tokens: { access_token: 'SUPER_SECRET_OAUTH_TOKEN_NEVER_LEAK' },
    },
  }));
  writeFileSync(join(agentDir, 'credentials', 'totp-github-bot.json'), JSON.stringify({
    secret_dpapi: 'SUPER_SECRET_DPAPI_BLOB',
  }));
  writeFileSync(join(agentDir, 'page-publishing.json'), JSON.stringify({
    destinations: [{ destination: 'reports', visibility: 'public', authorized: true, transport: 'r2' }],
  }));
  writeFileSync(
    join(agentDir, 'r2-upload.env'),
    'R2_ACCOUNT_ID=acc\nR2_ACCESS_KEY_ID=ak\nR2_SECRET_ACCESS_KEY=SUPER_SECRET_R2_KEY\nR2_BUCKET=b\nR2_PUBLIC_BASE=https://r.example.test\n',
  );
  for (const s of ['web-research', 'visual-qa', 'agent-identity-auth', 'publish-artifact']) {
    writeFileSync(join(agentDir, 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
  }
  writeFileSync(join(homeDir, '.agents', 'skills', 'ego-browser', 'SKILL.md'), '---\nname: ego-browser\n---\n');

  const nowMs = Date.parse('2026-12-15T10:00:00Z');
  const store = new ExternalEventStore(':memory:', { now: () => nowMs });
  try {
    store.registerServiceAccount({
      service: 'github',
      label: 'bot',
      credentialRef: `dpapi:${join(agentDir, 'credentials', 'totp-github-bot.json')}`,
      expiresAt: '2026-12-18T10:00:00Z',
    });

    const manifest = probeComputerUseCapabilities({
      agentDir,
      homeDir,
      now: () => nowMs,
      externalEvents: store,
      resolveEgo: () => ({ path: 'C:/ego/ego-browser.exe', source: 'junction' }),
      env: {
        PI_AGENT_RESEND_MAILBOX: 'agent@example.test',
        PI_AGENT_RESEND_API_KEY: 're_SUPER_SECRET_KEY',
        PI_AGENT_SMTP_HOST: 'smtp.example.test',
        PI_AGENT_SMTP_USER: 'resend',
        PI_AGENT_SMTP_PASSWORD: 'SUPER_SECRET_SMTP_PASSWORD',
        PI_AGENT_SMTP_FROM: 'agent@example.test',
        PI_AGENT_WEBHOOK_ENABLED: '1',
      },
      webhookStatus: () => ({
        handle: {
          status: () => ({
            host: '127.0.0.1',
            port: 8787,
            startedAt: '2026-12-15T09:00:00Z',
            received: 1,
            accepted: 1,
            duplicates: 0,
            conflicts: 0,
            rejected: 0,
            rateLimited: 0,
            lastRequestAt: '2026-12-15T09:30:00Z',
          }),
        },
      }),
    });

    const serialized = JSON.stringify(manifest);
    assert.doesNotMatch(serialized, /SUPER_SECRET_/);
    assert.equal(manifest.browser.egoAvailable, true);
    assert.equal(manifest.mcp.workerMcpEnabled, false);
    assert.deepEqual(manifest.identity.totpLabels, ['github-bot']);
    assert.equal(manifest.identity.serviceAccounts.expiringSoon, 1);
    assert.equal(manifest.publishing.r2EnvReady, true);
    assert.deepEqual(manifest.skills.byDomain.research, ['web-research']);
    assert.deepEqual(manifest.skills.byDomain['web-interaction'], ['agent-identity-auth', 'ego-browser']);
    assert.deepEqual(manifest.skills.byDomain['dev-verify'], ['visual-qa']);
    assert.deepEqual(manifest.skills.byDomain['artifact-publish'], ['publish-artifact']);

    assert.equal(manifest.defaultModel, 'magpie/workbuddy/deepseek-v4.1-flash');
    assert.equal(manifest.mcp.configured.find(m => m.name === 'exa')?.authMode, 'no_oauth_required');
    assert.equal(manifest.mcp.configured.find(m => m.name === 'cloudflare-api')?.authMode, 'oauth_recorded');
    assert.match(recommendComputerUseRoute('public-research', manifest).primaryEntry, /mcp:exa.*免 OAuth/);
    assert.equal(recommendComputerUseRoute('cloudflare-ops', manifest).ready, true);
    assert.equal(recommendComputerUseRoute('account-auth', manifest).ready, true);
    const visualRoute = recommendComputerUseRoute('visual-verify', manifest);
    assert.equal(visualRoute.ready, true);
    assert.ok(visualRoute.guardrails.some(g => g.includes('env/printenv')));
    assert.equal(recommendComputerUseRoute('artifact-publish', manifest).ready, true);
    assert.equal(recommendComputerUseRoute('external-event', manifest).ready, true);

    const summary = formatCapabilitySummary(manifest);
    assert.match(summary, /cloudflare-api\(auth\)/);
    assert.match(summary, /exa\(public\)/);
    assert.match(summary, /TOTP:1/);
    assert.match(summary, /告警1/);
  } finally {
    store.close();
  }
}));

test('缺少能力时路由器精准报缺口且不盲目放行 Cloudflare 写操作', () => withTempDir(dir => {
  const manifest = probeComputerUseCapabilities({
    agentDir: dir,
    homeDir: dir,
    env: {},
    resolveEgo: () => { throw new Error('not found'); },
  });
  const cf = recommendComputerUseRoute('cloudflare-ops', manifest);
  assert.equal(cf.ready, false);
  assert.equal(cf.fallbackEntry, null);
  assert.ok(cf.gaps.some(g => g.includes('cloudflare-api')));

  const visual = recommendComputerUseRoute('visual-verify', manifest);
  assert.equal(visual.ready, false);
  assert.ok(visual.gaps.some(g => g.includes('ego-browser')));
}));

test('Visual QA 核验真实图像头、拦截缺陷并区分 failed/unverified/passed', () => withTempDir(dir => {
  const desktopPng = join(dir, 'desktop.png');
  const mobilePng = join(dir, 'mobile.png');
  const fakePng = join(dir, 'fake.png');
  const outDir = join(dir, 'qa-out');
  writeFileSync(desktopPng, TINY_PNG);
  writeFileSync(mobilePng, TINY_PNG);
  writeFileSync(fakePng, 'not a real image');

  assert.equal(detectImageFormat(TINY_PNG), 'png');
  assert.equal(detectImageFormat(Buffer.from('not a real image')), null);

  // 伪造图像文件必须直接拒绝
  assert.throws(() => recordVisualQa({
    target: 'https://example.test/report.html',
    modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
    attempt: 1,
    outputDir: outDir,
    shots: [{
      label: 'desktop',
      screenshotPath: fakePng,
      viewport: { width: 1280, height: 800 },
      loadPassed: true,
      layoutPassed: true,
      horizontalOverflow: false,
      consoleErrors: 0,
      pageErrors: 0,
      nativeVisionVerified: true,
      sensitiveInfoChecked: true,
      findings: [],
    }],
  }), /不是合法的 PNG\/JPEG\/WebP/);

  // 存在横向溢出或控制台报错时强制判 failed
  const failed = recordVisualQa({
    target: 'https://example.test/report.html',
    modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
    attempt: 1,
    outputDir: outDir,
    shots: [{
      label: 'mobile-375x812',
      screenshotPath: mobilePng,
      viewport: { width: 375, height: 812 },
      loadPassed: true,
      layoutPassed: true,
      horizontalOverflow: true,
      consoleErrors: 1,
      pageErrors: 0,
      nativeVisionVerified: true,
      sensitiveInfoChecked: true,
      findings: ['表格撑破手机视口'],
    }],
  });
  assert.equal(failed.verdict, 'failed');
  assert.ok(failed.failureReasons.some(r => r.includes('横向溢出')));
  assert.ok(failed.failureReasons.some(r => r.includes('console error')));

  // 未原生读图或代理未核对直通时只能判 unverified
  const unverified = recordVisualQa({
    target: 'https://example.test/report.html',
    modelId: 'magpie/old-alias',
    attempt: 1,
    outputDir: outDir,
    proxyVerifiedNative: false,
    shots: [{
      label: 'desktop-1280x800',
      screenshotPath: desktopPng,
      viewport: { width: 1280, height: 800 },
      loadPassed: true,
      layoutPassed: true,
      horizontalOverflow: false,
      consoleErrors: 0,
      pageErrors: 0,
      nativeVisionVerified: false,
      sensitiveInfoChecked: true,
      findings: [],
    }],
  });
  assert.equal(unverified.verdict, 'unverified');

  // 双视口全部满足条件才判 passed 并生成可追溯 JSON + Markdown 证据
  const passed = recordVisualQa({
    target: 'https://example.test/report.html',
    taskId: 'goal-visual-1',
    modelId: 'magpie/workbuddy/deepseek-v4.1-flash',
    attempt: 2,
    outputDir: outDir,
    shots: [
      {
        label: 'desktop-1280x800',
        screenshotPath: desktopPng,
        viewport: { width: 1280, height: 800 },
        loadPassed: true,
        layoutPassed: true,
        horizontalOverflow: false,
        consoleErrors: 0,
        pageErrors: 0,
        nativeVisionVerified: true,
        sensitiveInfoChecked: true,
        findings: ['桌面排版清晰，无报错'],
      },
      {
        label: 'mobile-375x812',
        screenshotPath: mobilePng,
        viewport: { width: 375, height: 812 },
        loadPassed: true,
        layoutPassed: true,
        horizontalOverflow: false,
        consoleErrors: 0,
        pageErrors: 0,
        nativeVisionVerified: true,
        sensitiveInfoChecked: true,
        findings: ['375px 无横向溢出，表格内部滚动'],
      },
    ],
  });
  assert.equal(passed.verdict, 'passed');
  assert.equal(passed.shots.length, 2);
  assert.equal(passed.shots[0].sha256.length, 64);
  assert.ok(existsSync(passed.jsonPath));
  assert.ok(existsSync(passed.markdownPath));
  const md = readFileSync(passed.markdownPath, 'utf8');
  assert.match(md, /Visual QA 视觉验收报告/);
  assert.match(md, /mobile-375x812/);
  assert.match(md, /passed/);
}));

test('服务账号巡检器识别即将过期/失效引用、同日去重、失败不盲重发且恢复后解除抑制', () => withTempDir(async dir => {
  let nowMs = Date.parse('2026-12-15T08:00:00Z');
  const existingFile = join(dir, 'cred.bin');
  const missingFile = join(dir, 'missing.bin');
  writeFileSync(existingFile, 'opaque');

  const store = new ExternalEventStore(':memory:', { now: () => nowMs });
  try {
    store.registerServiceAccount({
      service: 'cloudflare',
      label: 'deploy-token',
      credentialRef: `file:${existingFile}`,
      expiresAt: '2026-12-18T08:00:00Z',
    });
    const missing = store.registerServiceAccount({
      service: 'resend',
      label: 'inbound',
      credentialRef: `dpapi:${missingFile}`,
    });

    const initialAlerts = evaluateServiceAccountAlerts(store.listServiceAccounts(), nowMs, 7);
    assert.equal(initialAlerts.length, 2);
    assert.deepEqual(initialAlerts.map(a => a.issue).sort(), ['expiring_soon', 'missing_ref']);

    const sent: string[] = [];
    const monitor = new ServiceAccountMonitor({
      store,
      now: () => nowMs,
      expiringSoonDays: 7,
      notify: async text => { sent.push(text); },
    });

    const first = await monitor.tick();
    assert.equal(first.alerted, 2);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /expiring_soon/);
    assert.match(sent[0], /missing_ref/);

    // 同日再次巡检不重复刷屏
    const second = await monitor.tick();
    assert.equal(second.alerted, 0);
    assert.equal(second.skipped, 2);
    assert.equal(sent.length, 1);

    // 修复缺失凭据文件后再删除，应重新触发提醒
    writeFileSync(missingFile, 'restored');
    const recovered = await monitor.tick();
    assert.equal(recovered.alerted, 0);
    rmSync(missingFile);
    const regressed = await monitor.tick();
    assert.equal(regressed.alerted, 1);
    assert.equal(sent.length, 2);

    // 撤销后不再告警
    store.revokeServiceAccount(missing.id, '已下线');
    const afterRevoke = evaluateServiceAccountAlerts(store.listServiceAccounts(), nowMs, 7);
    assert.equal(afterRevoke.some(a => a.accountId === missing.id), false);

    // 发送失败记为 unknown，不自动连环重发
    let attempts = 0;
    const failingMonitor = new ServiceAccountMonitor({
      store,
      now: () => nowMs,
      notify: async () => {
        attempts += 1;
        throw new Error('telegram timeout');
      },
    });
    await failingMonitor.tick();
    await failingMonitor.tick();
    assert.equal(attempts, 1);
  } finally {
    store.close();
  }
}));

test('Cloudflare Edge Worker 模板与本机签名 Webhook 状态机端到端互通（申请 + 发布 + 蜜罐 + 幂等）', async () => {
  const secret = 'work-pi-edge-e2e-secret-at-least-32-chars!!';
  const publishToken = 'publish-bearer-token-32-chars-minimum';
  const store = new ExternalEventStore(':memory:');
  const relayInbox = new RelayInbox(':memory:');
  const notices: string[] = [];

  const ingress = await startWebhookIngress({
    store,
    secret,
    host: '127.0.0.1',
    port: 0,
    allowedTypes: EXTERNAL_EVENT_TYPES,
    allowedSources: ['edge-apply-form', 'edge-publish-hook'],
  });
  const dispatcher = new ExternalEventDispatcher({
    store,
    handlers: createExternalEventHandlers(),
    notify: async text => {
      notices.push(text);
      return { target: 'test-chat', messageIds: [notices.length] };
    },
  });

  try {
    const edgeHandler = createEdgeWebhookHandler({ fetchImpl: fetch });
    const env = {
      TARGET_WEBHOOK_URL: `http://${ingress.host}:${ingress.port}/webhook`,
      WORK_PI_WEBHOOK_SECRET: secret,
      PUBLISH_BEARER_TOKEN: publishToken,
      APPLY_SOURCE: 'edge-apply-form',
      PUBLISH_SOURCE: 'edge-publish-hook',
      ALLOWED_ORIGIN: 'https://example.com',
    };

    // 1. 健康检查不泄露密钥
    const health = await edgeHandler(new Request('https://hooks.example.com/health'), env);
    assert.equal(health.status, 200);
    const healthText = await health.text();
    assert.doesNotMatch(healthText, new RegExp(secret));

    // 2. 蜜罐拦截垃圾提交，不进入本机状态机
    const spam = await edgeHandler(new Request('https://hooks.example.com/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bot', email: 'bot@spam.test', request: 'buy', _hp: 'filled' }),
    }), env);
    assert.equal(spam.status, 202);
    assert.equal(store.counts().verified, 0);

    // 3. 真实申请表单 -> Edge Worker 签名 -> 本机验签入库 -> 调度通知待审 -> 幂等重放不重复
    const applyBody = JSON.stringify({
      applicationId: 'edge-app-001',
      name: '林同学',
      email: 'lin@example.com',
      request: '申请试用自动化工作台并预约交流',
      sourceUrl: 'https://example.com/apply',
    });
    const firstApply = await edgeHandler(new Request('https://hooks.example.com/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://example.com' },
      body: applyBody,
    }), env);
    assert.equal(firstApply.status, 202);
    assert.equal(firstApply.headers.get('access-control-allow-origin'), 'https://example.com');

    const dupApply = await edgeHandler(new Request('https://hooks.example.com/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: applyBody,
    }), env);
    assert.equal(dupApply.status, 200);

    await dispatcher.runOnce();
    const apps = store.listApplications({ status: 'pending_review' });
    assert.equal(apps.length, 1);
    assert.equal(apps[0].externalId, 'edge-app-001');
    assert.equal(apps[0].noticeState, 'success');

    // 批准后入队受限起草 Relay
    store.decideApplication(apps[0].id, 'approved', {
      evidence: '/application approve edge-app-001',
      decidedBy: 'telegram-command',
      queueApprovalRelay: true,
    });
    const queued = store.flushApprovalRelays(draft => relayInbox.enqueue(draft));
    assert.equal(queued, 1);

    // 4. 内容发布钩子：无 Bearer 拒绝，合法 Bearer 签发入库并推送通知
    const badPublish = await edgeHandler(new Request('https://hooks.example.com/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '新文章', url: 'https://example.com/posts/cu' }),
    }), env);
    assert.equal(badPublish.status, 401);

    const goodPublish = await edgeHandler(new Request('https://hooks.example.com/publish', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${publishToken}`,
      },
      body: JSON.stringify({
        title: 'Computer Use 工程落地记录',
        url: 'https://example.com/posts/computer-use',
        site: 'example.com',
        publishedAt: '2026-12-15T20:00:00+08:00',
      }),
    }), env);
    assert.equal(goodPublish.status, 202);

    await dispatcher.runOnce();
    assert.equal(store.counts().handled, 2);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /Computer Use 工程落地记录/);
  } finally {
    dispatcher.stop();
    await ingress.close();
    relayInbox.close();
    store.close();
  }
});
