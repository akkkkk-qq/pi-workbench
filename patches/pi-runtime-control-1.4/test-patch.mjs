// Pi 1.4.0 + @llblab/pi-telegram 0.45.0 自包含补丁与外围扩展离线回归测试。
// 全部文件复制到 os.tmpdir() 独立副本执行，绝不修改主仓运行态目录或任何真实数据，
// 也不访问真实模型或真实 Telegram Bot API。

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const installerPath = join(here, 'install.mjs');
const manifestPath = join(here, 'manifest.json');
const syncScriptPath = join(repoRoot, 'vendor', 'sync-pi-telegram.mjs');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

const CONTROL_PORT_KEY = Symbol.for('work-pi.task-control.v1');
const CONTROL_MSG_KEY = Symbol.for('work-pi.task-control.message.v1');
const CORE_HANDSHAKE_KEY = Symbol.for('work-pi.task-control.core.v1');
const BRIDGE_SILENCE_KEY = Symbol.for('work-pi.task-control.bridges.v1');
const FOREIGN_CHANNEL_KEY = Symbol.for('work-pi.foreign-channel.v1');
const RELAY_OWNER_KEY = Symbol.for('work-pi.telegram.relay-owner.v1');

const sha256File = filePath => createHash('sha256').update(readFileSync(filePath)).digest('hex');

/** 解析只读运行态源文件根路径（兼容主仓与 git worktree）。 */
function resolveSourceRepoRoot() {
  if (existsSync(join(repoRoot, 'runtimes', 'pi-1.4.0'))) return repoRoot;
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const candidate = resolve(repoRoot, commonDir, '..');
    if (existsSync(join(candidate, 'runtimes', 'pi-1.4.0'))) return candidate;
  } catch {
    // 忽略 git 查询失败
  }
  return repoRoot;
}

const sourceRoot = resolveSourceRepoRoot();
const livePiPkg = join(sourceRoot, 'runtimes', 'pi-1.4.0', 'node_modules', '@earendil-works', 'pi-coding-agent');
const liveAgentPkg = join(sourceRoot, 'runtimes', 'pi-1.4.0', 'node_modules', '@earendil-works', 'pi-agent-core');
const liveRuntimeNodeModules = join(sourceRoot, 'runtimes', 'pi-1.4.0', 'node_modules');
const liveBridgeDir = join(sourceRoot, '.pi-agent-joye', 'npm', 'node_modules', '@llblab', 'pi-telegram');
const vendorBridgeDir = join(sourceRoot, 'vendor', 'pi-telegram');

/** 定位未打补丁的 Pi 1.4.0 原始基线备份（只读）。 */
function findV0PiBackup() {
  const backupRoot = join(sourceRoot, '.runtime', 'pi-1.4-patch-backup');
  if (!existsSync(backupRoot)) return undefined;
  for (const entry of readdirSync(backupRoot)) {
    const dir = join(backupRoot, entry);
    const sessionFile = join(dir, 'session.js');
    if (existsSync(sessionFile) && sha256File(sessionFile) === manifest.session.before[0]) {
      return dir;
    }
  }
  return undefined;
}

const v0PiBackupDir = findV0PiBackup();

/** 安全清理临时目录：先非递归解除所有 junction，避免误删只读源目录。 */
const createdJunctions = [];
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function linkReadonlyDir(target, linkPath) {
  symlinkSync(target, linkPath, 'junction');
  createdJunctions.push(linkPath);
}

function cleanupTempArtifacts() {
  while (createdJunctions.length > 0) {
    const j = createdJunctions.pop();
    try {
      unlinkSync(j);
    } catch {
      // 已删除时忽略
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 尽力清理临时目录
    }
  }
}

/**
 * 在 os.tmpdir() 中构建完整的独立 Pi 1.4.0 + @llblab/pi-telegram 沙盒副本。
 * baseline='v0' 使用原始未打补丁字节，baseline='v1' 使用当前运行态 v1 字节。
 * 仅对非补丁只读依赖建 junction，所有待补丁包均为真实文件副本。
 */
function createIsolatedSandbox(baseline, { withFullRuntimeDeps = false } = {}) {
  const root = makeTempDir(`workpi-patch-${baseline}-`);
  const nm = join(root, 'node_modules');
  const scope = join(nm, '@earendil-works');
  const piDir = join(scope, 'pi-coding-agent');
  const agentDir = join(scope, 'pi-agent-core');
  const bridgeDir = join(root, 'pi-telegram');
  const backupDir = join(root, 'backups');

  mkdirSync(scope, { recursive: true });
  mkdirSync(backupDir, { recursive: true });

  if (withFullRuntimeDeps) {
    // 挂接除被补丁两包外的只读依赖，支持直接 import patched agent-session.js / chunk-*.js 及启动隔离 CLI。
    for (const entry of readdirSync(liveRuntimeNodeModules)) {
      if (entry === '@earendil-works') continue;
      linkReadonlyDir(join(liveRuntimeNodeModules, entry), join(nm, entry));
    }
    const liveScope = join(liveRuntimeNodeModules, '@earendil-works');
    for (const entry of readdirSync(liveScope)) {
      if (entry === 'pi-coding-agent' || entry === 'pi-agent-core') continue;
      linkReadonlyDir(join(liveScope, entry), join(scope, entry));
    }
    const sinclairSrc = join(sourceRoot, 'agent-workspace', 'node_modules', '@sinclair');
    if (existsSync(sinclairSrc) && !existsSync(join(nm, '@sinclair'))) {
      linkReadonlyDir(sinclairSrc, join(nm, '@sinclair'));
    }
    cpSync(join(livePiPkg, 'package.json'), join(piDir, 'package.json'));
    cpSync(join(livePiPkg, 'dist'), join(piDir, 'dist'), { recursive: true });
    cpSync(join(liveAgentPkg, 'package.json'), join(agentDir, 'package.json'));
    cpSync(join(liveAgentPkg, 'dist'), join(agentDir, 'dist'), { recursive: true });
  } else {
    mkdirSync(join(piDir, 'dist', 'core'), { recursive: true });
    mkdirSync(join(piDir, 'dist', 'bundle', 'chunks'), { recursive: true });
    mkdirSync(join(agentDir, 'dist'), { recursive: true });
    cpSync(join(livePiPkg, 'package.json'), join(piDir, 'package.json'));
    cpSync(join(livePiPkg, 'dist', 'core', 'agent-session.js'), join(piDir, 'dist', 'core', 'agent-session.js'));
    cpSync(
      join(livePiPkg, 'dist', 'bundle', 'chunks', 'chunk-MM3LKT73.js'),
      join(piDir, 'dist', 'bundle', 'chunks', 'chunk-MM3LKT73.js'),
    );
    cpSync(join(liveAgentPkg, 'package.json'), join(agentDir, 'package.json'));
    cpSync(join(liveAgentPkg, 'dist', 'agent.js'), join(agentDir, 'dist', 'agent.js'));
    cpSync(join(liveAgentPkg, 'dist', 'agent-loop.js'), join(agentDir, 'dist', 'agent-loop.js'));
  }

  if (baseline === 'v0') {
    assert.ok(v0PiBackupDir, 'Expected unpatched Pi 1.4.0 backup for v0 baseline test');
    cpSync(join(v0PiBackupDir, 'session.js'), join(piDir, 'dist', 'core', 'agent-session.js'));
    cpSync(join(v0PiBackupDir, 'agent.js'), join(agentDir, 'dist', 'agent.js'));
    cpSync(join(v0PiBackupDir, 'loop.js'), join(agentDir, 'dist', 'agent-loop.js'));
    cpSync(join(v0PiBackupDir, 'bundle.js'), join(piDir, 'dist', 'bundle', 'chunks', 'chunk-MM3LKT73.js'));
    cpSync(vendorBridgeDir, bridgeDir, { recursive: true });
  } else {
    cpSync(liveBridgeDir, bridgeDir, { recursive: true });
  }

  return { root, piDir, agentDir, bridgeDir, backupDir };
}

function runInstaller(args) {
  return spawnSync(process.execPath, [installerPath, ...args], { encoding: 'utf8' });
}

/** 冻结契约对应的内存 ForeignChannelPort 参考实现。 */
function createForeignChannelPort() {
  const issued = new WeakMap();
  const activeBySession = new Map();
  const settledBySession = new Map();
  return {
    issue(content, ticket) {
      issued.set(content, ticket);
    },
    take(content) {
      const ticket = issued.get(content);
      issued.delete(content);
      return ticket;
    },
    activate(sessionId, ticket) {
      activeBySession.set(sessionId, ticket);
      ticket.onStart?.();
    },
    finish(sessionId, ticket, error) {
      const current = activeBySession.get(sessionId);
      const target = ticket ?? current;
      if (current && (!ticket || current === ticket)) {
        activeBySession.delete(sessionId);
      }
      if (!target) return;
      if (error !== undefined) {
        target.onFail?.(error);
      } else {
        settledBySession.set(sessionId, target.channel);
        target.onSettled?.();
      }
    },
    active(sessionId) {
      if (sessionId !== undefined) return activeBySession.get(sessionId);
      return activeBySession.values().next().value;
    },
    isActive(sessionId) {
      if (sessionId !== undefined) return activeBySession.has(sessionId);
      return activeBySession.size > 0;
    },
    lastSettledChannel(sessionId) {
      if (sessionId !== undefined) return settledBySession.get(sessionId);
      return settledBySession.values().next().value;
    },
    markSettled(sessionId, channel) {
      settledBySession.set(sessionId, channel);
    },
  };
}

function createFakeSessionInstance(AgentSessionCtor, overrides = {}) {
  const session = Object.create(AgentSessionCtor.prototype);
  const events = [];
  session._isEmittingAgentSettled = false;
  session._deferredSettledActions = [];
  session._compactionAbortController = undefined;
  session._isAgentRunActive = false;
  session._agentRunAbortRequested = false;
  session._pendingNextTurnMessages = [];
  session._pendingToolNames = new Set();
  session._steeringMessages = [];
  session._followUpMessages = [];
  session._failedResponse = undefined;
  session._runSystemPromptOptions = undefined;
  session._cacheWarmer = undefined;
  session._baseSystemPromptOptions = { selectedTools: [] };
  session._sessionManager = { getSessionId: () => overrides.sessionId ?? 'sess-test' };
  Object.defineProperty(session, 'sessionId', {
    get: () => overrides.sessionId ?? 'sess-test',
    configurable: true,
  });
  Object.defineProperty(session, 'isStreaming', {
    get: () => session._isAgentRunActive,
    configurable: true,
  });
  Object.defineProperty(session, 'model', {
    get: () => ('model' in overrides ? overrides.model : { provider: 'fixture', id: 'm1' }),
    configurable: true,
  });
  Object.defineProperty(session, 'promptTemplates', {
    get: () => [],
    configurable: true,
  });
  session._modelRuntime = overrides.modelRuntime ?? {
    hasConfiguredAuth: () => true,
    checkAuth: async () => 'ok',
    isUsingOAuth: () => false,
  };
  session._extensionRunner = overrides.extensionRunner ?? {
    hasHandlers: () => false,
    emit: async ev => {
      events.push(ev);
    },
    emitInput: async (text, images) => ({ action: 'continue', text, images }),
    getCommand: () => undefined,
  };
  session._emit = ev => {
    events.push({ subscriber: true, ...ev });
  };
  session._emitQueueUpdate = () => {};
  session._tryExecuteExtensionCommand = overrides.tryExecuteExtensionCommand ?? (async () => false);
  session._runInputHandlers = overrides.runInputHandlers ?? (async (text, images) => ({ text, images }));
  session._expandSkillCommand = overrides.expandSkillCommand ?? (text => text);
  session._prepareRun = overrides.prepareRun ?? (async trigger => [{ role: 'user', content: [{ type: 'text', text: trigger.prompt }] }]);
  session._flushPendingBashMessages = () => {};
  session._flushPendingCustomMessages = () => {};
  session._resolveIdleWaitIfIdle = () => {};
  session._recordSelection = () => {};
  session._handlePostAgentRun = async () => false;
  session._runBeforeSettleBoundary = async () => false;
  session._finishCancelledRetry = () => {};
  session.agent = overrides.agent ?? {
    prompt: async () => {},
    continue: async () => {},
    steer: () => {},
    followUp: () => {},
    abort: () => {},
  };
  return { session, events };
}

let runtimeSandbox;

before(() => {
  runtimeSandbox = createIsolatedSandbox('v1', { withFullRuntimeDeps: true });
  const res = runInstaller([
    '--pi-root',
    runtimeSandbox.piDir,
    '--bridge-root',
    runtimeSandbox.bridgeDir,
    '--backup-root',
    runtimeSandbox.backupDir,
  ]);
  assert.equal(res.status, 0, `sandbox patch install failed: ${res.stderr}\n${res.stdout}`);
});

after(() => {
  delete globalThis[FOREIGN_CHANNEL_KEY];
  delete globalThis[CONTROL_PORT_KEY];
  cleanupTempArtifacts();
});

describe('1. 自包含 install.mjs 与 manifest.json 多基线幂等安装与校验', () => {
  test('原始 v0 基线与运行态 v1 基线均可升级到唯一确定 after 哈希，且支持幂等重装与漂移拦截', () => {
    const sbV0 = createIsolatedSandbox('v0');
    const sbV1 = createIsolatedSandbox('v1');

    // 安装前 --verify 均应返回 1 且报告差异（绝不抛旧 Bridge drift 异常）
    const preV0 = runInstaller(['--pi-root', sbV0.piDir, '--bridge-root', sbV0.bridgeDir, '--verify']);
    assert.equal(preV0.status, 1);
    const preV0Json = JSON.parse(preV0.stdout);
    assert.equal(preV0Json.ok, false);
    assert.equal(preV0Json.mismatched.length, 9);

    const preV1 = runInstaller(['--pi-root', sbV1.piDir, '--bridge-root', sbV1.bridgeDir, '--verify']);
    assert.equal(preV1.status, 1);
    const preV1Json = JSON.parse(preV1.stdout);
    assert.equal(preV1Json.ok, false);
    assert.ok(preV1Json.mismatched.includes('session'));
    assert.ok(preV1Json.mismatched.includes('bundle'));
    assert.ok(preV1Json.mismatched.includes('bridgeBindings'));
    assert.ok(preV1Json.mismatched.includes('bridgeExtension'));
    assert.ok(preV1Json.mismatched.includes('bridgeQueue'));
    assert.ok(preV1Json.mismatched.includes('bridgePrompts'));

    // 分别执行安装
    const instV0 = runInstaller([
      '--pi-root',
      sbV0.piDir,
      '--bridge-root',
      sbV0.bridgeDir,
      '--backup-root',
      sbV0.backupDir,
    ]);
    assert.equal(instV0.status, 0, instV0.stderr);
    assert.equal(JSON.parse(instV0.stdout).installed, true);

    const instV1 = runInstaller([
      '--pi-root',
      sbV1.piDir,
      '--bridge-root',
      sbV1.bridgeDir,
      '--backup-root',
      sbV1.backupDir,
    ]);
    assert.equal(instV1.status, 0, instV1.stderr);
    assert.equal(JSON.parse(instV1.stdout).installed, true);

    // 两条路径产出的 9 个文件逐字节哈希完全一致且等于 manifest.after
    const relTargets = [
      ['session', sb => join(sb.piDir, 'dist/core/agent-session.js')],
      ['agent', sb => join(sb.agentDir, 'dist/agent.js')],
      ['loop', sb => join(sb.agentDir, 'dist/agent-loop.js')],
      ['bundle', sb => join(sb.piDir, 'dist/bundle/chunks/chunk-MM3LKT73.js')],
      ['bridgeEntry', sb => join(sb.bridgeDir, 'index.ts')],
      ['bridgeBindings', sb => join(sb.bridgeDir, 'lib/bindings.ts')],
      ['bridgeExtension', sb => join(sb.bridgeDir, 'lib/extension.ts')],
      ['bridgeQueue', sb => join(sb.bridgeDir, 'lib/queue.ts')],
      ['bridgePrompts', sb => join(sb.bridgeDir, 'lib/prompts.ts')],
    ];
    for (const [kind, getter] of relTargets) {
      const h0 = sha256File(getter(sbV0));
      const h1 = sha256File(getter(sbV1));
      assert.equal(h0, manifest[kind].after, `v0 ${kind} after hash mismatch`);
      assert.equal(h1, manifest[kind].after, `v1 ${kind} after hash mismatch`);
    }

    // 幂等重装（无需 --backup-root）与 --verify / --bridge-only --verify 全绿
    const idem = runInstaller(['--pi-root', sbV0.piDir, '--bridge-root', sbV0.bridgeDir]);
    assert.equal(idem.status, 0, idem.stderr);
    assert.equal(JSON.parse(idem.stdout).alreadyInstalled, true);

    const verV0 = runInstaller(['--pi-root', sbV0.piDir, '--bridge-root', sbV0.bridgeDir, '--verify']);
    assert.equal(verV0.status, 0, verV0.stdout + verV0.stderr);
    assert.equal(JSON.parse(verV0.stdout).ok, true);

    const verBridge = runInstaller(['--bridge-only', '--bridge-root', sbV1.bridgeDir, '--verify']);
    assert.equal(verBridge.status, 0, verBridge.stdout + verBridge.stderr);
    assert.equal(JSON.parse(verBridge.stdout).ok, true);

    // 漂移检测：篡改 1 字节后 --verify 返回非零，安装拒绝未知字节
    const bindingsPath = join(sbV1.bridgeDir, 'lib/bindings.ts');
    writeFileSync(bindingsPath, readFileSync(bindingsPath, 'utf8') + '\n// drift\n', 'utf8');
    const verDrift = runInstaller(['--pi-root', sbV1.piDir, '--bridge-root', sbV1.bridgeDir, '--verify']);
    assert.equal(verDrift.status, 1);
    assert.deepEqual(JSON.parse(verDrift.stdout).mismatched, ['bridgeBindings']);

    const instDrift = runInstaller([
      '--pi-root',
      sbV1.piDir,
      '--bridge-root',
      sbV1.bridgeDir,
      '--backup-root',
      sbV1.backupDir,
    ]);
    assert.notEqual(instDrift.status, 0);
    assert.match(instDrift.stderr, /Unknown bytes/);
  });
});

describe('2. vendor/sync-pi-telegram.mjs 同步后补丁护栏', () => {
  test('带 --pi-root 同步后自动重装补丁并校验全绿；缺 --pi-root 时检测到漂移以非零退出', () => {
    const sb = createIsolatedSandbox('v1');
    const syncBackup = join(sb.root, 'sync-backup');

    // 场景 A：提供 --pi-root，同步覆盖后自动恢复所有 5 项桥接补丁并通过校验
    const okRun = spawnSync(
      process.execPath,
      [
        syncScriptPath,
        '--source',
        vendorBridgeDir,
        '--target',
        sb.bridgeDir,
        '--pi-root',
        sb.piDir,
        '--backup-root',
        syncBackup,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0, `${okRun.stdout}\n${okRun.stderr}`);
    assert.match(okRun.stdout, /patch-guard: OK \(re-applied and verified\)/);
    assert.equal(sha256File(join(sb.bridgeDir, 'lib/bindings.ts')), manifest.bridgeBindings.after);
    assert.equal(sha256File(join(sb.bridgeDir, 'lib/queue.ts')), manifest.bridgeQueue.after);

    // 场景 B：缺少 --pi-root（--no-detect-pi），同步未打补丁源码后桥接校验必须失败退出
    const driftRun = spawnSync(
      process.execPath,
      [
        syncScriptPath,
        '--source',
        vendorBridgeDir,
        '--target',
        sb.bridgeDir,
        '--no-detect-pi',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(driftRun.status, 0, 'Expected non-zero exit when bridge patch drifts without --pi-root');
    assert.match(driftRun.stderr, /bridge patch drift detected/);
  });
});

describe('3. Pi 1.4.0 Core 补丁（agent-session.js 与 bundle chunk-MM3LKT73.js）全路径验证', () => {
  const targets = [
    ['agent-session.js', () => join(runtimeSandbox.piDir, 'dist/core/agent-session.js')],
    ['chunk-MM3LKT73.js', () => join(runtimeSandbox.piDir, 'dist/bundle/chunks/chunk-MM3LKT73.js')],
  ];

  for (const [label, getModulePath] of targets) {
    test(`${label}: 正常外来回合、agent_settled 时序与 lastSettledChannel 切换`, async () => {
      const { AgentSession } = await import(pathToFileURL(getModulePath()).href);
      const foreignPort = createForeignChannelPort();
      globalThis[FOREIGN_CHANNEL_KEY] = foreignPort;

      const trace = [];
      const { session } = createFakeSessionInstance(AgentSession, {
        sessionId: 'sess-order',
        runInputHandlers: async (text, images) => {
          trace.push(`onInput:active=${foreignPort.isActive('sess-order')}`);
          await new Promise(r => setTimeout(r, 5));
          return { text, images };
        },
        prepareRun: async trigger => {
          trace.push(`prepareRun:active=${foreignPort.isActive('sess-order')}`);
          return [{ role: 'user', content: [{ type: 'text', text: trigger.prompt }] }];
        },
        agent: {
          prompt: async () => {
            trace.push(`agentPrompt:active=${foreignPort.isActive('sess-order')}`);
          },
          continue: async () => {},
          steer: () => {},
          followUp: () => {},
          abort: () => {},
        },
        extensionRunner: {
          hasHandlers: () => false,
          emit: async ev => {
            if (ev.type === 'agent_settled') {
              trace.push(`ext1:settled:active=${foreignPort.isActive('sess-order')}`);
              await new Promise(r => setTimeout(r, 10));
              trace.push(`ext2:settled:active=${foreignPort.isActive('sess-order')}`);
            }
          },
        },
      });

      const content = [{ type: 'text', text: 'hello from feishu' }];
      foreignPort.issue(content, {
        channel: 'feishu',
        sessionId: 'sess-order',
        target: { chatId: 'oc_1' },
        onStart: () => trace.push('onStart'),
        onFail: err => trace.push(`onFail:${err}`),
        onSettled: () => trace.push('onSettled'),
      });

      await session.sendUserMessage(content);
      trace.push(`after:active=${foreignPort.isActive('sess-order')}:last=${foreignPort.lastSettledChannel('sess-order')}`);

      assert.deepEqual(trace, [
        'onStart',
        'onInput:active=true',
        'prepareRun:active=true',
        'agentPrompt:active=true',
        'ext1:settled:active=true',
        'ext2:settled:active=true',
        'onSettled',
        'after:active=false:last=feishu',
      ]);

      // 紧接着执行内部控制回合：不能覆盖 lastSettledChannel='feishu'
      const internalContent = [{ type: 'text', text: 'internal relay' }];
      const issuedControl = new WeakMap();
      const cap = { eventId: 'e1', sessionId: 'sess-order', generation: 'g', token: {}, check: () => true };
      issuedControl.set(internalContent, cap);
      globalThis[CONTROL_PORT_KEY] = {
        take: obj => {
          const v = issuedControl.get(obj);
          issuedControl.delete(obj);
          return v;
        },
        begin: () => {},
        observe: () => {},
        internal: () => false,
      };
      await session.sendUserMessage(internalContent);
      assert.equal(foreignPort.lastSettledChannel('sess-order'), 'feishu');

      // 紧接着执行普通本地回合：_startRun 立即切为 local 且结束后为 local
      let settledDuringLocalStart;
      session._prepareRun = async () => {
        settledDuringLocalStart = foreignPort.lastSettledChannel('sess-order');
        return [{ role: 'user', content: [{ type: 'text', text: 'local' }] }];
      };
      await session.sendUserMessage('ordinary local turn');
      assert.equal(settledDuringLocalStart, 'local');
      assert.equal(foreignPort.lastSettledChannel('sess-order'), 'local');

      // 紧接着执行 Telegram 回合（模拟 pi-telegram 在 agent_settled 标记 'telegram'）：不被 core 覆盖回 local
      session._extensionRunner = {
        hasHandlers: () => false,
        emit: async ev => {
          if (ev.type === 'agent_settled') foreignPort.markSettled('sess-order', 'telegram');
        },
      };
      await session.sendUserMessage('ordinary telegram turn');
      assert.equal(foreignPort.lastSettledChannel('sess-order'), 'telegram');
      delete globalThis[CONTROL_PORT_KEY];
    });

    test(`${label}: 10 类预检早退/非法状态 + _prepareRun 抛错 + 运行期抛错 + agent_settled 延迟重入均确定性收口`, async () => {
      const { AgentSession } = await import(pathToFileURL(getModulePath()).href);
      const foreignPort = createForeignChannelPort();
      globalThis[FOREIGN_CHANNEL_KEY] = foreignPort;

      async function assertPreflightFails(caseName, overrides, callFn, expectStart = false) {
        const sid = `sess-${caseName}`;
        const { session } = createFakeSessionInstance(AgentSession, { sessionId: sid, ...overrides });
        let starts = 0;
        let fails = 0;
        let settles = 0;
        const content = overrides.rawContent ?? [{ type: 'text', text: overrides.promptText ?? 'feishu msg' }];
        foreignPort.issue(content, {
          channel: 'feishu',
          sessionId: sid,
          target: { chatId: 'oc_1' },
          onStart: () => { starts += 1; },
          onFail: () => { fails += 1; },
          onSettled: () => { settles += 1; },
        });
        await callFn(session, content);
        assert.equal(starts, expectStart ? 1 : 0, `${caseName}: unexpected onStart count`);
        assert.equal(fails, 1, `${caseName}: onFail must fire exactly once`);
        assert.equal(settles, 0, `${caseName}: onSettled must not fire`);
        assert.equal(foreignPort.isActive(sid), false, `${caseName}: foreign channel must not remain locked`);
        assert.equal(session._isAgentRunActive, false, `${caseName}: _isAgentRunActive must reset`);
      }

      // 1) content 规范化异常（非可迭代对象）
      await assertPreflightFails('bad-content', { rawContent: { notIterable: true } }, async (s, c) => {
        await assert.rejects(() => s.sendUserMessage(c));
      });

      // 2) 扩展命令早退（handled）
      await assertPreflightFails(
        'ext-command-handled',
        { promptText: '/work', tryExecuteExtensionCommand: async () => true },
        async (s, c) => {
          await s.sendUserMessage(c, { expandPromptTemplates: true });
        },
      );

      // 3) 压缩进行中抛错
      await assertPreflightFails('compacting', {}, async (s, c) => {
        s._compactionAbortController = new AbortController();
        await assert.rejects(() => s.sendUserMessage(c), /compaction is in progress/);
      });

      // 4) input 钩子返回 handled（激活在 _runInputHandlers 前，拦截后立刻回收至 isActive=false）
      let inputHandledSawActive = false;
      await assertPreflightFails(
        'input-handled',
        {
          runInputHandlers: async () => {
            inputHandledSawActive = foreignPort.isActive('sess-input-handled');
            return undefined;
          },
        },
        async (s, c) => {
          await s.sendUserMessage(c);
        },
        true,
      );
      assert.equal(inputHandledSawActive, true, 'input-handled must observe active foreign turn during onInput');

      // 5) input 钩子抛错
      await assertPreflightFails(
        'input-throws',
        { runInputHandlers: async () => { throw new Error('input boom'); } },
        async (s, c) => {
          await assert.rejects(() => s.sendUserMessage(c), /input boom/);
        },
        true,
      );

      // 6) skill 展开抛错
      await assertPreflightFails(
        'skill-expand-throws',
        {
          promptText: '/skill:broken',
          expandSkillCommand: () => { throw new Error('skill boom'); },
        },
        async (s, c) => {
          await assert.rejects(() => s.sendUserMessage(c, { expandPromptTemplates: true }), /skill boom/);
        },
        true,
      );

      // 7) 流式中且未指定 deliverAs（在激活前拦截，绝不触碰或静默已有活跃 Telegram 回合）
      await assertPreflightFails('streaming-no-behavior', {}, async (s, c) => {
        s._isAgentRunActive = true;
        await assert.rejects(() => s.sendUserMessage(c), /already processing/);
        s._isAgentRunActive = false;
      });

      // 8) 流式中指定 deliverAs=followUp/steer（禁止 L10 混入活跃回合，且不激活覆盖）
      let queuedCalls = 0;
      await assertPreflightFails(
        'streaming-followup-blocked',
        {
          agent: {
            prompt: async () => {},
            continue: async () => {},
            steer: () => { queuedCalls += 1; },
            followUp: () => { queuedCalls += 1; },
            abort: () => {},
          },
        },
        async (s, c) => {
          s._isAgentRunActive = true;
          await assert.rejects(() => s.sendUserMessage(c, { deliverAs: 'followUp' }), /Foreign channel turn cannot be queued/);
          s._isAgentRunActive = false;
        },
      );
      assert.equal(queuedCalls, 0, 'Foreign turn must never enqueue into active streaming run');

      // 8b) 已有活跃外来回合时，并发第二个外来回合在激活前拒绝且不覆盖原活跃票据
      {
        const sid = 'sess-concurrent-foreign';
        const { session: sConc } = createFakeSessionInstance(AgentSession, { sessionId: sid });
        const existingTicket = { channel: 'feishu', sessionId: sid, target: { chatId: 'oc_1' } };
        foreignPort.activate(sid, existingTicket);
        let secondStarts = 0;
        let secondFails = 0;
        const secondContent = [{ type: 'text', text: 'competing feishu turn' }];
        foreignPort.issue(secondContent, {
          channel: 'feishu',
          sessionId: sid,
          target: { chatId: 'oc_2' },
          onStart: () => { secondStarts += 1; },
          onFail: () => { secondFails += 1; },
        });
        await assert.rejects(() => sConc.sendUserMessage(secondContent), /already active/);
        assert.equal(secondStarts, 0);
        assert.equal(secondFails, 1);
        assert.equal(foreignPort.active(sid), existingTicket, 'Existing active foreign ticket must not be clobbered');
        foreignPort.finish(sid);
      }

      // 9) 未选择模型
      await assertPreflightFails('no-model', { model: undefined }, async (s, c) => {
        await assert.rejects(() => s.sendUserMessage(c));
      }, true);

      // 10) 无可用认证 / checkAuth 抛错
      await assertPreflightFails(
        'no-auth',
        { modelRuntime: { hasConfiguredAuth: () => false, checkAuth: async () => undefined, isUsingOAuth: () => false } },
        async (s, c) => {
          await assert.rejects(() => s.sendUserMessage(c));
        },
        true,
      );

      // 11) _prepareRun 抛错：onStart 已触发，随后确定性触发 onFail 并释放锁
      await assertPreflightFails(
        'prepare-run-throws',
        { prepareRun: async () => { throw new Error('prepare boom'); } },
        async (s, c) => {
          await assert.rejects(() => s.sendUserMessage(c), /prepare boom/);
        },
        true,
      );

      // 12) agent.prompt 运行期抛错：_emitAgentSettled(runError) 后触发 onFail
      await assertPreflightFails(
        'agent-prompt-throws',
        {
          agent: {
            prompt: async () => { throw new Error('stream boom'); },
            continue: async () => {},
            steer: () => {},
            followUp: () => {},
            abort: () => {},
          },
        },
        async (s, c) => {
          await assert.rejects(() => s.sendUserMessage(c), /stream boom/);
        },
        true,
      );

      // 13) 在 Turn 1 的 agent_settled 期间发起 Turn 2（走 _deferredSettledActions）：不提前失败，顺畅完成两轮
      const events2 = [];
      let turn1SettledCallback;
      const content2 = [{ type: 'text', text: 'deferred feishu turn 2' }];
      const { session: sDef } = createFakeSessionInstance(AgentSession, {
        sessionId: 'sess-defer',
        extensionRunner: {
          hasHandlers: () => false,
          emit: async ev => {
            if (ev.type === 'agent_settled' && turn1SettledCallback) {
              const fn = turn1SettledCallback;
              turn1SettledCallback = undefined;
              await fn();
            }
          },
        },
      });
      const content1 = [{ type: 'text', text: 'feishu turn 1' }];
      foreignPort.issue(content1, {
        channel: 'feishu',
        sessionId: 'sess-defer',
        target: { chatId: 'oc_1' },
        onStart: () => events2.push('t1:start'),
        onFail: e => events2.push(`t1:fail:${e}`),
        onSettled: () => events2.push('t1:settled'),
      });
      foreignPort.issue(content2, {
        channel: 'feishu',
        sessionId: 'sess-defer',
        target: { chatId: 'oc_1' },
        onStart: () => events2.push('t2:start'),
        onFail: e => events2.push(`t2:fail:${e}`),
        onSettled: () => events2.push('t2:settled'),
      });
      turn1SettledCallback = async () => {
        events2.push('t1:enqueue-t2');
        await sDef.sendUserMessage(content2);
      };
      await sDef.sendUserMessage(content1);
      assert.deepEqual(events2, ['t1:start', 't1:enqueue-t2', 't1:settled', 't2:start', 't2:settled']);
      assert.equal(foreignPort.isActive('sess-defer'), false);
    });
  }
});

describe('4. @llblab/pi-telegram 补丁：L1-L12 零泄漏、context-budget 压缩静默、队列防饿死与 BRIDGE_SILENCE_KEY', () => {
  test('index.ts worker 角色隔离 + lib/prompts.ts 空 prompt 防崩溃 + lib/queue.ts L9 就绪门禁', async () => {
    // 4.1 lib/prompts.ts: options.prompt 为 undefined 时不再抛 TypeError
    const promptsMod = await import(pathToFileURL(join(runtimeSandbox.bridgeDir, 'lib/prompts.ts')).href);
    const promptRes = promptsMod.buildTelegramBridgeSystemPrompt({
      prompt: undefined,
      systemPrompt: 'BASE',
      localSystemPromptSuffix: '\nLOCAL',
      telegramTurnSystemPromptSuffix: '\nTG',
    });
    assert.equal(promptRes.systemPrompt, 'BASE\nLOCAL');

    // 4.2 lib/queue.ts: 外来回合活跃期间禁止 Telegram 队列看门狗派发（防 L9）
    const queueMod = await import(pathToFileURL(join(runtimeSandbox.bridgeDir, 'lib/queue.ts')).href);
    const foreignPort = createForeignChannelPort();
    globalThis[FOREIGN_CHANNEL_KEY] = foreignPort;

    const canDispatch = queueMod.createTelegramDispatchReadinessChecker({
      isCompactionInProgress: () => false,
      hasActiveTurn: () => false,
      hasDispatchPending: () => false,
      isIdle: () => true,
      hasPendingMessages: () => false,
    });
    const ctx = { sessionManager: { getSessionId: () => 'sess-q' } };
    assert.equal(canDispatch(ctx), true);

    foreignPort.activate('sess-q', { channel: 'feishu', sessionId: 'sess-q', target: { chatId: 'oc_q' } });
    assert.equal(canDispatch(ctx), false, 'Queue readiness checker must block during active foreign turn');
    assert.equal(canDispatch({}), false, 'Queue readiness checker must block even without sessionManager');

    foreignPort.finish('sess-q');
    assert.equal(canDispatch(ctx), true, 'Queue readiness checker must recover after foreign turn settles');

    // 4.3 index.ts: worker 角色跳过 Telegram 扩展初始化
    const prevRole = process.env.PI_AGENT_WORKSPACE_ROLE;
    try {
      process.env.PI_AGENT_WORKSPACE_ROLE = 'worker';
      const entryMod = await import(pathToFileURL(join(runtimeSandbox.bridgeDir, 'index.ts')).href);
      let registered = 0;
      const fakePi = new Proxy({}, {
        get: (_t, prop) => (..._args) => {
          registered += 1;
          return prop === 'getCommands' ? [] : undefined;
        },
      });
      entryMod.default(fakePi);
      assert.equal(registered, 0, 'Worker role must skip Telegram extension registration');
    } finally {
      if (prevRole === undefined) delete process.env.PI_AGENT_WORKSPACE_ROLE;
      else process.env.PI_AGENT_WORKSPACE_ROLE = prevRole;
    }
  });

  test('lib/extension.ts 初始化注册 BRIDGE_SILENCE_KEY 且 relayOwner().idle 感知外来通道', async () => {
    delete globalThis[BRIDGE_SILENCE_KEY];
    delete globalThis[RELAY_OWNER_KEY];
    const extMod = await import(pathToFileURL(join(runtimeSandbox.bridgeDir, 'lib/extension.ts')).href);
    const foreignPort = createForeignChannelPort();
    globalThis[FOREIGN_CHANNEL_KEY] = foreignPort;

    const handlers = new Map();
    const fakePi = {
      on: (name, fn) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand: () => {},
      registerTool: () => {},
      registerFlag: () => {},
      registerShortcut: () => {},
      registerMessageRenderer: () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
      getCommands: () => [],
      getActiveTools: () => [],
      setActiveTools: () => {},
      getThinkingLevel: () => 'off',
      setThinkingLevel: () => {},
      setModel: async () => true,
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    };

    extMod.default(fakePi);

    // 验证 BRIDGE_SILENCE_KEY 已在初始化时声明 telegram: { loaded: true, silent: true }
    assert.deepEqual(globalThis[BRIDGE_SILENCE_KEY]?.telegram, { loaded: true, silent: true });

    // 验证源码中 relayOwner().idle 已接入 foreignPort?.isActive 守卫
    const extSource = readFileSync(join(runtimeSandbox.bridgeDir, 'lib/extension.ts'), 'utf8');
    assert.match(extSource, /!foreignPort\?\.isActive\?\.\(ctx\.sessionManager\.getSessionId\(\)\)/);

    // 清理启动期间可能注册的关闭钩子
    const shutdownHandlers = handlers.get('session_shutdown') ?? [];
    for (const fn of shutdownHandlers) {
      try {
        await fn({ reason: 'test' }, {
          mode: 'tui',
          hasUI: false,
          isIdle: () => true,
          hasPendingMessages: () => false,
          sessionManager: { getSessionId: () => 'sess-ext', getLeafId: () => null },
        });
      } catch {
        // 测试桩最小上下文可忽略
      }
    }
  });

  test('lib/bindings.ts 全量 L1-L6/L9/L11/L12 防泄漏 + context-budget 回合后压缩静默 + 队列防饿死', async () => {
    const bindingsMod = await import(pathToFileURL(join(runtimeSandbox.bridgeDir, 'lib/bindings.ts')).href);
    const foreignPort = createForeignChannelPort();
    globalThis[FOREIGN_CHANNEL_KEY] = foreignPort;
    delete globalThis[CONTROL_PORT_KEY];

    assert.equal(globalThis[CORE_HANDSHAKE_KEY]?.bridge, true);

    const handlers = new Map();
    const counters = {
      recordInputSource: 0,
      abortHandlerSet: 0,
      typingStart: 0,
      typingStop: 0,
      activityEvents: 0,
      compactionActivityEvents: 0,
      previewEvents: 0,
      sendCalls: 0,
      deferredDispatchRequests: 0,
      compactionStateChanges: [],
    };
    let compactionInProgress = false;
    let hasActiveTelegramTurn = false;

    const callable = () => undefined;
    const universal = new Proxy(callable, { get: (_t, p) => (p === 'then' ? undefined : universal) });
    const bag = (values = {}) => new Proxy(values, { get: (t, p) => (p in t ? t[p] : universal) });

    const pi = bag({
      on: (name, fn) => handlers.set(name, fn),
    });
    const activityRuntime = bag({
      recordInputSource: () => { counters.recordInputSource += 1; },
      onAgentStart: () => { counters.activityEvents += 1; },
      onToolStart: () => { counters.activityEvents += 1; },
      onToolUpdate: () => { counters.activityEvents += 1; },
      onToolEnd: () => { counters.activityEvents += 1; },
      onAssistantEvent: () => { counters.activityEvents += 1; },
      onAssistantMessageEnd: () => { counters.activityEvents += 1; },
      onCompactionStart: () => { counters.activityEvents += 1; counters.compactionActivityEvents += 1; },
      onCompactionEnd: () => { counters.activityEvents += 1; counters.compactionActivityEvents += 1; },
      onCompactionAbandoned: () => {},
      onUiPromptStart: () => { counters.activityEvents += 1; },
      onUiPromptEnd: () => { counters.activityEvents += 1; },
      onAgentEnd: () => { counters.activityEvents += 1; },
      onAgentSettled: () => { counters.activityEvents += 1; },
    });
    const previewRuntime = bag({
      onMessageStart: () => { counters.previewEvents += 1; },
      onMessageUpdate: () => { counters.previewEvents += 1; },
      seal: () => { counters.previewEvents += 1; },
      invalidate: () => {},
    });
    const lifecycle = bag({
      isCompactionInProgress: () => compactionInProgress,
      setCompactionInProgress: value => {
        compactionInProgress = value;
        counters.compactionStateChanges.push(value);
      },
      hasDispatchPending: () => false,
      clearDispatchPending: () => {},
      getActiveToolExecutions: () => 0,
      setActiveToolExecutions: () => {},
      resetActiveToolExecutions: () => {},
      setFoldQueuedPromptsIntoHistory: () => {},
    });
    const abort = bag({
      setHandler: () => { counters.abortHandlerSet += 1; },
      abortTurn: () => {},
    });
    const telegramQueueStore = bag({
      getQueuedItems: () => [],
      setQueuedItems: () => {},
    });
    const promptDispatchRuntime = bag({
      startTypingLoop: () => { counters.typingStart += 1; },
    });
    const typing = bag({
      stop: () => { counters.typingStop += 1; },
    });
    const activeTurnRuntime = bag({
      get: () => (hasActiveTelegramTurn ? { chatId: 1001, target: { chatId: 1001 }, queuedAttachments: [] } : undefined),
      has: () => hasActiveTelegramTurn,
      set: () => { hasActiveTelegramTurn = true; },
      clear: () => { hasActiveTelegramTurn = false; },
    });
    const deferredQueueDispatchRuntime = bag({
      request: () => { counters.deferredDispatchRequests += 1; },
    });
    const pendingDeliveries = [];
    const publicationRuntime = bag({
      capture: () => ({ target: { chatId: 1001 }, isCurrent: () => true }),
      reserve: () => bag({ cancel: () => {}, publish: async () => { counters.sendCalls += 1; } }),
      enqueue: task => {
        const p = Promise.resolve().then(task);
        pendingDeliveries.push(p);
        return p;
      },
    });

    bindingsMod.registerTelegramLifecycleRuntimeHooks(
      bag({
        pi,
        abort,
        telegramQueueStore,
        activityRuntime,
        previewRuntime,
        lifecycle,
        promptDispatchRuntime,
        typing,
        activeTurnRuntime,
        deferredQueueDispatchRuntime,
        dispatchNextQueuedTelegramTurn: () => {},
        publicationRuntime,
        sendTextReply: async () => { counters.sendCalls += 1; },
        sendMarkdownReply: async () => { counters.sendCalls += 1; },
        isSessionContextActive: () => true,
        canSendAgentActivity: () => true,
        proactivePushTargetGetter: () => ({ chatId: 1001 }),
        assistantOutputRuntime: bag({ start: () => {}, stop: () => {}, waitForIdle: async () => {} }),
        sessionLifecycleRuntime: bag(),
        modelContextAvailabilityRuntime: bag({ reconcile: () => {} }),
        modelSwitchController: bag({ triggerPendingAbort: () => {}, clearPendingSwitch: () => {} }),
        updateStatus: () => {},
        recordRuntimeEvent: () => {},
      }),
    );

    const sid = 'sess-bindings';
    const ctx = bag({ sessionManager: bag({ getSessionId: () => sid }) });
    const assistantMsg = { role: 'assistant', content: [{ type: 'text', text: 'feishu reply' }], stopReason: 'stop' };

    // === 阶段 A：活跃飞书回合（L1-L6、L9、L11、L12 全部零泄漏） ===
    foreignPort.activate(sid, { channel: 'feishu', sessionId: sid, target: { chatId: 'oc_b' } });

    await handlers.get('input')({ source: 'extension', text: 'hi' }, ctx);
    const beforeRes = await handlers.get('before_agent_start')({ prompt: 'hi', systemPrompt: 'SYS' }, ctx);
    assert.equal(beforeRes, undefined, 'L12: foreign turn must not inject Telegram system prompt suffix');

    await handlers.get('agent_start')({}, ctx);
    await handlers.get('session_before_compact')({ reason: 'threshold' }, ctx);
    assert.equal(compactionInProgress, true, 'L6: compactionInProgress must stay synchronized');
    await handlers.get('session_compact')({ reason: 'threshold' }, ctx);
    assert.equal(compactionInProgress, false, 'L6: compactionInProgress must reset on compact end');
    await handlers.get('tool_execution_start')({ toolCallId: 'c1', toolName: 'bash', args: {} }, ctx);
    await handlers.get('tool_execution_update')({ toolCallId: 'c1', toolName: 'bash', partialResult: {} }, ctx);
    await handlers.get('tool_execution_end')({ toolCallId: 'c1', toolName: 'bash', result: {}, isError: false }, ctx);
    await handlers.get('message_start')({ message: assistantMsg }, ctx);
    await handlers.get('message_update')({ message: assistantMsg, assistantMessageEvent: { type: 'text_delta', delta: 'x' } }, ctx);
    await handlers.get('message_end')({ message: assistantMsg }, ctx);
    await handlers.get('ui_prompt_start')({ kind: 'confirm', title: 't' }, ctx);
    await handlers.get('ui_prompt_end')({}, ctx);
    await handlers.get('agent_end')({ messages: [assistantMsg] }, ctx);
    await handlers.get('agent_settled')({}, ctx);
    await Promise.all(pendingDeliveries.splice(0));

    assert.equal(counters.recordInputSource, 0, 'onInput must skip foreign turn');
    assert.equal(counters.abortHandlerSet, 0, 'L9/L11: onAgentStart must not bind Telegram activeTurn or abort handler');
    assert.equal(counters.typingStart, 0, 'L4/L5/L6: 0 Telegram typing during foreign turn');
    assert.equal(counters.activityEvents, 0, 'L1/L2/L3: 0 Telegram activity projection during foreign turn');
    assert.equal(counters.previewEvents, 0, 'L1: 0 Telegram preview during foreign turn');
    assert.equal(counters.sendCalls, 0, 'L1/L6: 0 Telegram outbound messages during foreign turn');
    assert.ok(counters.deferredDispatchRequests >= 1, 'onAgentSettled must request deferred Telegram queue dispatch');

    // === 阶段 B：飞书回合已结束，context-budget 在 setImmediate 后触发压缩（L6 post-turn） ===
    foreignPort.finish(sid);
    assert.equal(foreignPort.isActive(sid), false);
    assert.equal(foreignPort.lastSettledChannel(sid), 'feishu');

    await handlers.get('session_before_compact')({ reason: 'manual' }, ctx);
    assert.equal(compactionInProgress, true);
    await handlers.get('ui_prompt_end')({}, ctx);
    await handlers.get('session_compact')({ reason: 'manual' }, ctx);
    assert.equal(compactionInProgress, false);
    await handlers.get('session_before_compact')({ reason: 'manual' }, ctx);
    await handlers.get('session_compact_failed')({ aborted: false }, ctx);
    assert.equal(compactionInProgress, false);
    await Promise.all(pendingDeliveries.splice(0));

    assert.equal(counters.typingStart, 0, 'L6 post-turn: 0 Telegram typing during post-Feishu compaction');
    assert.equal(counters.sendCalls, 0, 'L6 post-turn: 0 Telegram compaction notices after Feishu turn');
    assert.equal(counters.compactionActivityEvents, 0, 'L6 post-turn: 0 activity compaction events after Feishu turn');

    // === 阶段 C：后续普通 Telegram 回合恢复正常投影、压缩通知、typing 与 markSettled('telegram') ===
    hasActiveTelegramTurn = true;
    foreignPort.markSettled(sid, 'local');
    const tgBefore = await handlers.get('before_agent_start')({ prompt: '[telegram] hi', systemPrompt: 'SYS' }, ctx);
    assert.ok(String(tgBefore?.systemPrompt).includes('Telegram'));
    await handlers.get('agent_start')({}, ctx);
    await handlers.get('session_before_compact')({ reason: 'threshold' }, ctx);
    await handlers.get('session_compact')({ reason: 'threshold' }, ctx);
    await handlers.get('message_update')({ message: assistantMsg, assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }, ctx);
    await handlers.get('agent_settled')({}, ctx);
    await Promise.all(pendingDeliveries.splice(0));

    assert.ok(counters.typingStart > 0, 'Ordinary Telegram turn must start typing');
    assert.ok(counters.sendCalls >= 2, 'Ordinary Telegram turn compaction must notify Telegram');
    assert.ok(counters.activityEvents > 0, 'Ordinary Telegram turn must project activity');
    assert.equal(foreignPort.lastSettledChannel(sid), 'telegram', 'Telegram settled turn must markSettled("telegram")');
  });

  test('P1-1 联合实证：真实 agent-session.js 异步 input 预检期间 isActive=true、onInput 不写 pendingInputSource、queue.ts 门禁返回 false、handled 立刻释放', async () => {
    const { AgentSession } = await import(pathToFileURL(join(runtimeSandbox.piDir, 'dist/core/agent-session.js')).href);
    const bindingsMod = await import(pathToFileURL(join(runtimeSandbox.bridgeDir, 'lib/bindings.ts')).href);
    const queueMod = await import(pathToFileURL(join(runtimeSandbox.bridgeDir, 'lib/queue.ts')).href);

    const foreignPort = createForeignChannelPort();
    globalThis[FOREIGN_CHANNEL_KEY] = foreignPort;

    const tgHandlers = new Map();
    let recordInputSourceCalls = 0;
    const callable = () => undefined;
    const universal = new Proxy(callable, { get: (_t, p) => (p === 'then' ? undefined : universal) });
    const bag = (values = {}) => new Proxy(values, { get: (t, p) => (p in t ? t[p] : universal) });

    bindingsMod.registerTelegramLifecycleRuntimeHooks(
      bag({
        pi: bag({ on: (name, fn) => tgHandlers.set(name, fn) }),
        activityRuntime: bag({ recordInputSource: () => { recordInputSourceCalls += 1; } }),
        isSessionContextActive: () => true,
        canSendAgentActivity: () => true,
        activeTurnRuntime: bag({ get: () => undefined, has: () => false }),
        lifecycle: bag({ isCompactionInProgress: () => false }),
        publicationRuntime: bag({ enqueue: task => Promise.resolve().then(task) }),
      }),
    );

    const canDispatch = queueMod.createTelegramDispatchReadinessChecker({
      isCompactionInProgress: () => false,
      hasActiveTurn: () => false,
      hasDispatchPending: () => false,
      isIdle: () => true,
      hasPendingMessages: () => false,
    });

    const sid = 'sess-p11-joint';
    const ctx = bag({ sessionManager: bag({ getSessionId: () => sid }) });

    // 1) 正常飞书回合：异步 _runInputHandlers 期间 isActive=true，onInput 不写 pendingInputSource，queue readiness=false
    let activeDuringAsyncInput = false;
    let canDispatchDuringAsyncInput = true;
    let onStartCount = 0;
    let onSettledCount = 0;
    const { session } = createFakeSessionInstance(AgentSession, {
      sessionId: sid,
      runInputHandlers: async (text, images, source) => {
        activeDuringAsyncInput = foreignPort.isActive(sid);
        await tgHandlers.get('input')({ source, text }, ctx);
        await new Promise(r => setTimeout(r, 10));
        canDispatchDuringAsyncInput = canDispatch(ctx);
        return { text, images };
      },
    });

    const contentOk = [{ type: 'text', text: 'feishu async preflight' }];
    foreignPort.issue(contentOk, {
      channel: 'feishu',
      sessionId: sid,
      target: { chatId: 'oc_p11' },
      onStart: () => { onStartCount += 1; },
      onSettled: () => { onSettledCount += 1; },
    });

    assert.equal(canDispatch(ctx), true);
    await session.sendUserMessage(contentOk);
    assert.equal(activeDuringAsyncInput, true, 'isActiveDuringOnInput must be true');
    assert.equal(recordInputSourceCalls, 0, 'pi-telegram onInput must skip and never write pendingInputSource');
    assert.equal(canDispatchDuringAsyncInput, false, 'L9: queue.ts readiness checker must return false during async input');
    assert.equal(onStartCount, 1, 'onStart must fire exactly once (no duplicate activation in _startRun)');
    assert.equal(onSettledCount, 1);
    assert.equal(foreignPort.isActive(sid), false);
    assert.equal(canDispatch(ctx), true);

    // 2) input 返回 handled：期间 isActive=true 且 readiness=false；handled 后立刻归 false 且 readiness 恢复 true
    let handledActiveDuringInput = false;
    let handledCanDispatchDuringInput = true;
    let handledFails = 0;
    const { session: sessionHandled } = createFakeSessionInstance(AgentSession, {
      sessionId: sid,
      runInputHandlers: async (text, _images, source) => {
        handledActiveDuringInput = foreignPort.isActive(sid);
        await tgHandlers.get('input')({ source, text }, ctx);
        handledCanDispatchDuringInput = canDispatch(ctx);
        return undefined;
      },
    });
    const contentHandled = [{ type: 'text', text: 'feishu intercepted' }];
    foreignPort.issue(contentHandled, {
      channel: 'feishu',
      sessionId: sid,
      target: { chatId: 'oc_p11' },
      onFail: () => { handledFails += 1; },
    });
    await sessionHandled.sendUserMessage(contentHandled);
    assert.equal(handledActiveDuringInput, true);
    assert.equal(handledCanDispatchDuringInput, false);
    assert.equal(recordInputSourceCalls, 0);
    assert.equal(handledFails, 1);
    assert.equal(foreignPort.isActive(sid), false, 'isActive must immediately reset to false on input handled');
    assert.equal(canDispatch(ctx), true, 'Telegram queue readiness must immediately recover after input handled');
  });
});

describe('5. 外围扩展 .pi-agent-joye/extensions/mem0-autosediment.ts（L7 静默）', () => {
  test('飞书回合与内部回合照常写库但 0 Telegram Bot API 直推；普通 Telegram 回合正常推送', async () => {
    const tmpAgentDir = makeTempDir('workpi-mem0-test-');
    const memLog = join(tmpAgentDir, 'mem0-writes.jsonl');
    const fakeMem0Cli = join(tmpAgentDir, 'fake-mem0.mjs');
    writeFileSync(
      fakeMem0Cli,
      `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(memLog)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
console.log(JSON.stringify({ ok: true, ids: ['mem-' + Date.now()] }));
`,
      'utf8',
    );

    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const userText = parsed.messages?.[1]?.content ?? 'fact';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    should_save: true,
                    memory: `稳定偏好：${userText}`,
                    reason: '测试稳定事实',
                  }),
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const portNum = server.address().port;

    writeFileSync(
      join(tmpAgentDir, 'memory-config.json'),
      JSON.stringify({
        autoSediment: true,
        mem0: {
          enabled: true,
          python: process.execPath,
          cli: fakeMem0Cli,
          daemon: '',
          configPath: join(tmpAgentDir, 'unused.json'),
          userId: 'test',
          dataDir: join(tmpAgentDir, 'qdrant'),
          timeoutMs: 5000,
        },
        sediment: {
          baseUrl: `http://127.0.0.1:${portNum}/v1`,
          model: 'fixture-filter',
          timeoutMs: 5000,
          notifyTelegram: true,
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(tmpAgentDir, 'telegram.json'),
      JSON.stringify({
        profiles: { default: { botToken: '000000:synthetic-test-only', allowedUserId: 999001 } },
      }),
      'utf8',
    );

    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevKey = process.env.WORKPI_AUTOSEDIMENT_KEY;
    const origFetch = globalThis.fetch;
    const telegramApiCalls = [];

    try {
      process.env.PI_CODING_AGENT_DIR = tmpAgentDir;
      process.env.WORKPI_AUTOSEDIMENT_KEY = 'synthetic-local-key';

      globalThis.fetch = async (url, init) => {
        const href = String(url);
        if (href.startsWith('https://api.telegram.org/')) {
          telegramApiCalls.push({ url: href, body: JSON.parse(String(init?.body ?? '{}')) });
          return new Response(
            JSON.stringify({ ok: true, result: { message_id: 777, chat: { id: 999001 } } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return origFetch(url, init);
      };

      const modUrl = `${pathToFileURL(join(repoRoot, '.pi-agent-joye/extensions/mem0-autosediment.ts')).href}?t=${Date.now()}`;
      const mod = await import(modUrl);
      let agentEndHandler;
      mod.default({
        on: (event, fn) => {
          if (event === 'agent_end') agentEndHandler = fn;
        },
      });
      assert.ok(agentEndHandler, 'mem0-autosediment must register agent_end');

      const foreignPort = createForeignChannelPort();
      globalThis[FOREIGN_CHANNEL_KEY] = foreignPort;
      const ctx = {
        sessionManager: {
          getSessionId: () => 'sess-mem',
          getSessionFile: () => join(tmpAgentDir, 'sess.jsonl'),
          getBranch: () => [],
        },
      };

      // 1) 飞书回合：记忆照常落盘，但 0 次 Telegram 直推
      foreignPort.activate('sess-mem', { channel: 'feishu', sessionId: 'sess-mem', target: { chatId: 'oc_m' } });
      await agentEndHandler(
        { messages: [{ role: 'user', content: '记住以后所有飞书卡片都用中文标题' }] },
        ctx,
      );
      await new Promise(r => setTimeout(r, 30));
      let writes = readFileSync(memLog, 'utf8').trim().split('\n');
      assert.equal(writes.length, 1, 'Feishu turn must still write memory to mem0');
      assert.equal(telegramApiCalls.length, 0, 'L7: Feishu turn must NOT push to Telegram Bot API');
      foreignPort.finish('sess-mem');

      // 2) 内部回合（isInternalMessage === true）：记忆照常执行，0 次 Telegram 直推
      const internalAssistant = { role: 'assistant', content: 'internal ack' };
      globalThis[CONTROL_PORT_KEY] = {
        internal: () => false,
        isInternalMessage: msg => msg === internalAssistant,
      };
      await agentEndHandler(
        {
          messages: [
            { role: 'user', content: '记住以后后台验收统一用严格契约校验' },
            internalAssistant,
          ],
        },
        ctx,
      );
      await new Promise(r => setTimeout(r, 30));
      writes = readFileSync(memLog, 'utf8').trim().split('\n');
      assert.equal(writes.length, 2, 'Internal turn memory pipeline remains intact');
      assert.equal(telegramApiCalls.length, 0, 'L7: Internal turn must NOT push to Telegram Bot API');
      delete globalThis[CONTROL_PORT_KEY];

      // 3) 普通 Telegram 回合：记忆落盘且正常推送 1 次 Telegram Bot API
      await agentEndHandler(
        { messages: [{ role: 'user', content: '记住以后我的偏好是回复尽量简短' }] },
        ctx,
      );
      await new Promise(r => setTimeout(r, 50));
      writes = readFileSync(memLog, 'utf8').trim().split('\n');
      assert.equal(writes.length, 3, 'Ordinary Telegram turn writes memory to mem0');
      assert.equal(telegramApiCalls.length, 1, 'Ordinary Telegram turn must still push Telegram notice');
      assert.match(telegramApiCalls[0].body.text, /^🧠 已记忆：/);
    } finally {
      globalThis.fetch = origFetch;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevKey === undefined) delete process.env.WORKPI_AUTOSEDIMENT_KEY;
      else process.env.WORKPI_AUTOSEDIMENT_KEY = prevKey;
      delete globalThis[CONTROL_PORT_KEY];
      await new Promise(resolveClose => server.close(resolveClose));
    }
  });
});

describe('6. 外围扩展 .pi-agent-joye/extensions/empty-reply-guard.ts（L8 静默与 Symbol 修正）', () => {
  test('修正 work-pi.task-control.v1，跳过 internal/foreign/lastSettledChannel=feishu，普通回合正常重试', async () => {
    const src = readFileSync(join(repoRoot, '.pi-agent-joye/extensions/empty-reply-guard.ts'), 'utf8');
    assert.equal(src.includes('joye.pi.task-control.v1'), false, 'Old typo joye.pi.task-control.v1 must be removed');
    assert.ok(src.includes('work-pi.task-control.v1'));
    assert.ok(src.includes('work-pi.foreign-channel.v1'));

    const modUrl = `${pathToFileURL(join(repoRoot, '.pi-agent-joye/extensions/empty-reply-guard.ts')).href}?t=${Date.now()}`;
    const mod = await import(modUrl);

    const handlers = new Map();
    const sentRetries = [];
    mod.default({
      on: (name, fn) => handlers.set(name, fn),
      sendUserMessage: (text, opts) => sentRetries.push({ text, opts }),
    });

    const entries = new Map();
    let leafId = null;
    let seq = 0;
    const appendMsg = message => {
      const id = `e-${++seq}`;
      entries.set(id, { id, parentId: leafId, type: 'message', message });
      leafId = id;
      return message;
    };
    const sid = 'sess-empty';
    const ctx = {
      isIdle: () => true,
      hasPendingMessages: () => false,
      hasUI: false,
      signal: undefined,
      sessionManager: {
        getSessionId: () => sid,
        getLeafId: () => leafId,
        getEntry: id => entries.get(id),
      },
    };

    const foreignPort = createForeignChannelPort();
    globalThis[FOREIGN_CHANNEL_KEY] = foreignPort;
    delete globalThis[CONTROL_PORT_KEY];

    handlers.get('session_start')({}, ctx);

    // 1) 内部回合（模拟真实时序：message_start/turn_end 时 internal=true，agent_end 后 internal=false）
    let internalFlag = true;
    const internalEmptyAssistant = { role: 'assistant', content: [{ type: 'text', text: '   ' }], stopReason: 'stop' };
    globalThis[CONTROL_PORT_KEY] = {
      internal: s => s === sid && internalFlag,
      isInternalMessage: m => m === internalEmptyAssistant,
    };
    handlers.get('before_agent_start')({}, ctx);
    const u1 = appendMsg({ role: 'user', content: 'internal task' });
    handlers.get('message_start')({ message: u1 }, ctx);
    appendMsg(internalEmptyAssistant);
    handlers.get('turn_end')({}, ctx);
    internalFlag = false; // agent_end 清除 taskPort.internal(sid)
    handlers.get('agent_end')({}, ctx);
    handlers.get('agent_settled')({ aborted: false }, ctx);
    assert.equal(sentRetries.length, 0, 'L8: internal turn empty reply must NOT trigger auto-retry');
    delete globalThis[CONTROL_PORT_KEY];

    // 2) 活跃飞书回合（foreignPort.isActive(sid) === true）
    foreignPort.activate(sid, { channel: 'feishu', sessionId: sid, target: { chatId: 'oc_e' } });
    handlers.get('before_agent_start')({}, ctx);
    appendMsg({ role: 'user', content: 'feishu question 1' });
    appendMsg({ role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'stop' });
    handlers.get('agent_end')({}, ctx);
    handlers.get('agent_settled')({ aborted: false }, ctx);
    assert.equal(sentRetries.length, 0, 'L8: active foreign turn empty reply must NOT trigger auto-retry');
    foreignPort.finish(sid);

    // 3) 刚结束的飞书回合（isActive=false 但 lastSettledChannel='feishu'）
    handlers.get('before_agent_start')({}, ctx);
    appendMsg({ role: 'user', content: 'feishu question 2' });
    appendMsg({ role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'stop' });
    handlers.get('agent_end')({}, ctx);
    handlers.get('agent_settled')({ aborted: false }, ctx);
    assert.equal(sentRetries.length, 0, 'L8: just-settled feishu turn must NOT trigger auto-retry');

    // 4) 普通 Telegram 回合（lastSettledChannel='telegram'）空回复必须触发 1 次自动重试
    foreignPort.markSettled(sid, 'telegram');
    handlers.get('before_agent_start')({}, ctx);
    appendMsg({ role: 'user', content: 'telegram question' });
    appendMsg({ role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'stop' });
    handlers.get('agent_end')({}, ctx);
    handlers.get('agent_settled')({ aborted: false }, ctx);
    assert.equal(sentRetries.length, 1, 'Ordinary Telegram turn empty reply must trigger exactly 1 retry');
    assert.equal(sentRetries[0].opts.deliverAs, 'followUp');
  });
});

describe('7. 真实隔离 Pi 1.4.0 CLI (bundle) 进程外来回合端到端烟测', () => {
  test('真实 Pi 1.4.0 RPC 子进程下 ForeignTurnTicket 正常结算与 input 拦截失败回执', async () => {
    const cli = join(runtimeSandbox.piDir, 'dist/bundle/cli.js');
    const rpcRoot = makeTempDir('workpi-rpc-e2e-');
    const agentDir = join(rpcRoot, 'agent');
    mkdirSync(agentDir, { recursive: true });

    let providerCalls = 0;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', b => { body += b; });
      req.on('end', () => {
        providerCalls += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [delta, finish] of [[{ role: 'assistant', content: 'synthetic feishu reply' }, null], [{}, 'stop']]) {
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'local',
                object: 'chat.completion.chunk',
                model: 'fixture',
                choices: [{ index: 0, delta, finish_reason: finish }],
              }) +
              '\n\n',
          );
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));

    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
            api: 'openai-completions',
            apiKey: 'synthetic-local-only',
            models: [
              {
                id: 'fixture',
                name: 'Fixture',
                reasoning: false,
                input: ['text'],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 32000,
                maxTokens: 256,
              },
            ],
          },
        },
      }),
      'utf8',
    );

    const logFile = join(rpcRoot, 'probe.jsonl');
    const probeExt = join(rpcRoot, 'probe-foreign.mjs');
    writeFileSync(
      probeExt,
      `import { appendFileSync } from 'node:fs';
const FOREIGN_KEY = Symbol.for('work-pi.foreign-channel.v1');
const log = entry => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n', 'utf8');
export default function (pi) {
  const issued = new WeakMap();
  const active = new Map();
  const settled = new Map();
  const port = {
    issue(content, ticket) { issued.set(content, ticket); },
    take(content) { const t = issued.get(content); issued.delete(content); return t; },
    activate(sid, ticket) { active.set(sid, ticket); ticket.onStart?.(); },
    finish(sid, ticket, error) {
      const cur = active.get(sid);
      const target = ticket ?? cur;
      if (cur && (!ticket || cur === ticket)) active.delete(sid);
      if (!target) return;
      if (error !== undefined) target.onFail?.(error);
      else { settled.set(sid, target.channel); target.onSettled?.(); }
    },
    active(sid) { return sid !== undefined ? active.get(sid) : active.values().next().value; },
    isActive(sid) { return sid !== undefined ? active.has(sid) : active.size > 0; },
    lastSettledChannel(sid) { return sid !== undefined ? settled.get(sid) : settled.values().next().value; },
    markSettled(sid, ch) { settled.set(sid, ch); },
  };
  globalThis[FOREIGN_KEY] = port;

  pi.on('input', (event, ctx) => {
    const sid = ctx.sessionManager.getSessionId();
    log({ event: 'input', text: event.text, source: event.source, active: port.isActive(sid) });
    if (event.text === 'block-me') return { action: 'handled' };
  });
  pi.on('agent_settled', (_ev, ctx) => {
    const sid = ctx.sessionManager.getSessionId();
    log({ event: 'agent_settled', active: port.isActive(sid), last: port.lastSettledChannel(sid) ?? null });
  });
  pi.registerCommand('feishu-send', {
    handler: async (args, ctx) => {
      const sid = ctx.sessionManager.getSessionId();
      const content = [{ type: 'text', text: args }];
      port.issue(content, {
        channel: 'feishu',
        sessionId: sid,
        target: { chatId: 'oc_rpc' },
        onStart: () => log({ event: 'onStart', text: args }),
        onFail: err => log({ event: 'onFail', text: args, msg: String(err?.message ?? err) }),
        onSettled: () => log({ event: 'onSettled', text: args, last: port.lastSettledChannel(sid) }),
      });
      pi.sendUserMessage(content);
    },
  });
}
`,
      'utf8',
    );

    const env = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_AGENT_WORKSPACE_ROLE: 'interactive',
      NO_PROXY: '127.0.0.1,localhost',
    };
    for (const k of Object.keys(env)) {
      if (/^(PI_AGENT_|QQ_MAIL_)/i.test(k) && k !== 'PI_AGENT_WORKSPACE_ROLE') delete env[k];
    }

    const child = spawn(
      process.execPath,
      [
        cli,
        '--mode',
        'rpc',
        '--no-session',
        '--no-extensions',
        '--no-skills',
        '--no-mcp',
        '--provider',
        'fixture',
        '--model',
        'fixture',
        '-e',
        probeExt,
      ],
      { cwd: rpcRoot, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const rpcEvents = [];
    let stdoutBuf = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        try {
          rpcEvents.push(JSON.parse(line));
        } catch {
          // 忽略非 JSON 行
        }
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });

    const waitFor = async predicate => {
      const deadline = Date.now() + 20_000;
      while (!predicate()) {
        if (child.exitCode !== null) throw Error(`Pi RPC exited early (${child.exitCode}): ${stderr}`);
        if (Date.now() > deadline) throw Error(`Pi RPC timeout: ${stderr}\n${JSON.stringify(rpcEvents.slice(-5))}`);
        await new Promise(r => setTimeout(r, 25));
      }
    };
    const readLogs = () =>
      existsSync(logFile)
        ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : [];

    try {
      // 1) input 返回 handled 的早退路径：必须触发 onFail，不调用模型
      child.stdin.write(JSON.stringify({ id: 'p1', type: 'prompt', message: '/feishu-send block-me' }) + '\n');
      await waitFor(() => readLogs().some(e => e.event === 'onFail' && e.text === 'block-me'));
      assert.equal(providerCalls, 0);

      // 2) 正常飞书回合：onStart -> agent_settled(active=true) -> onSettled(last=feishu)
      child.stdin.write(JSON.stringify({ id: 'p2', type: 'prompt', message: '/feishu-send hello-rpc' }) + '\n');
      await waitFor(() => readLogs().some(e => e.event === 'onSettled' && e.text === 'hello-rpc'));
      assert.equal(providerCalls, 1);

      const logs = readLogs();
      const blockedInput = logs.find(e => e.event === 'input' && e.text === 'block-me');
      assert.equal(blockedInput?.active, true, 'RPC input handler must observe active=true for blocked foreign turn');
      const okInput = logs.find(e => e.event === 'input' && e.text === 'hello-rpc');
      assert.equal(okInput?.active, true, 'RPC input handler must observe active=true for normal foreign turn');
      const startCount = logs.filter(e => e.event === 'onStart' && e.text === 'hello-rpc').length;
      assert.equal(startCount, 1, 'RPC onStart must fire exactly once');
      const idxStart = logs.findIndex(e => e.event === 'onStart' && e.text === 'hello-rpc');
      const idxInput = logs.findIndex(e => e.event === 'input' && e.text === 'hello-rpc');
      const idxSettledEv = logs.findIndex(e => e.event === 'agent_settled' && e.active === true);
      const idxOnSettled = logs.findIndex(e => e.event === 'onSettled' && e.text === 'hello-rpc');
      assert.ok(idxStart >= 0 && idxInput > idxStart && idxSettledEv > idxInput && idxOnSettled > idxSettledEv, JSON.stringify(logs));
      assert.equal(logs[idxOnSettled].last, 'feishu');
    } finally {
      child.stdin.end();
      await new Promise(resolveExit => {
        if (child.exitCode !== null) return resolveExit();
        const timer = setTimeout(() => child.kill(), 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
      await new Promise(resolveClose => server.close(resolveClose));
    }
  });
});
