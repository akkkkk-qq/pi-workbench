import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { systemRunner, type CommandRunner } from '../src/herdr.ts';

const fixture = fileURLToPath(new URL('./fixtures/finite-worker.mjs', import.meta.url));
function request() {
  const root = mkdtempSync(join(tmpdir(), "herdr-policy 中文 '$ "));
  const cwd = join(root, 'project'); mkdirSync(cwd);
  return { taskId: 'goal', runId: 'run', phase: 'coder' as const, dir: join(root, 'runs', 'coder'), cwd, timeoutMs: 15_000, prompt: 'finite fixture' };
}
function restore(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}
for (const kind of ['pi', 'custom'] as const) test(`无宿主环境的 ${kind} 命令通过注入 Herdr 执行真实有限监督器`, async () => {
  const input = request();
  const previous = Object.fromEntries(['PI_AGENT_RUNNER_HOST', 'HERDR_ENV', 'PI_CLI_PATH'].map(key => [key, process.env[key]]));
  delete process.env.PI_AGENT_RUNNER_HOST; delete process.env.HERDR_ENV;
  const cli = join(input.cwd, 'fixture-cli.mjs');
  writeFileSync(cli, `await import(${JSON.stringify(new URL('./fixtures/finite-worker.mjs', import.meta.url).href)});`);
  process.env.PI_CLI_PATH = kind === 'pi' ? cli : join(input.cwd, 'missing-pi-cli');
  const calls: string[][] = [];
  let hostExit: Promise<number | null> | undefined;
  let started = false;
  const runner: CommandRunner = { async run(file, args) {
    assert.equal(file, 'herdr'); calls.push(args);
    if (args[1] === 'run') {
      assert.equal(started, false, 'CLI submission cannot acknowledge supervisor admission');
      assert.equal(args[2], 'wTest:p1');
      const child = spawn(args[3]!, args.slice(4), { windowsHide: true, stdio: 'ignore' });
      hostExit = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    }
    return { stdout: JSON.stringify({ result: args[0] === 'workspace' ? { workspace: { workspace_id: 'wTest' } }
      : args[1] === 'list' ? { panes: [{ pane_id: 'wTest:p1' }] } : { type: 'ok' } }), stderr: '' };
  } };
  try {
    const command = kind === 'custom' ? { file: process.execPath, args: [fixture, 'success', 'space "quote" $literal'] } : undefined;
    const evidence = new EvidenceRunner(command, 'test/model', { kind: 'herdr', runner });
    const receipt = await evidence.run({ ...input, onStarted() {
      const admission = JSON.parse(readFileSync(join(input.dir, 'host-started.json'), 'utf8'));
      assert.equal(admission.taskId, input.taskId); assert.equal(admission.runId, input.runId); assert.equal(admission.phase, input.phase);
      assert.ok(admission.supervisorPid > 0); started = true;
    } });
    assert.equal(await hostExit, 0); assert.equal(started, true); assert.equal(calls.length, 3);
    assert.equal(receipt.exitCode, 0); assert.ok(receipt.identity?.creationTime); assert.ok(receipt.identity.pid > 0);
    const saved = JSON.parse(readFileSync(join(input.dir, 'request.json'), 'utf8'));
    assert.equal(saved.command, process.execPath);
    assert.deepEqual(saved.args, command?.args ?? [cli, '--print', '--no-extensions', '--session-dir', join(input.dir, 'sessions'), '-e', 'builtin:mcp', '--model', 'test/model', `@${join(input.dir, 'prompt.txt')}`]);
    const artifact = receipt.artifacts[0]!;
    assert.equal(artifact.sha256, createHash('sha256').update(readFileSync(artifact.path)).digest('hex'));
    writeFileSync(artifact.path, 'changed'); assert.throws(() => evidence.read(input), /Artifact changed/);
  } finally { for (const [key, value] of Object.entries(previous)) restore(key, value); }
});
test('显式 detached 执行自定义命令', async () => {
  const input = request();
  const receipt = await new EvidenceRunner({ file: process.execPath, args: [fixture, 'success'] }, undefined, { kind: 'detached' }).run(input);
  assert.equal(receipt.exitCode, 0); assert.equal(existsSync(join(input.dir, 'herdr-intent.json')), false);
});
for (const value of ['invalid', '']) test(`非法宿主 ${JSON.stringify(value)} 在请求落盘前拒绝`, async () => {
  const input = request(); const previous = process.env.PI_AGENT_RUNNER_HOST; process.env.PI_AGENT_RUNNER_HOST = value;
  try {
    await assert.rejects(new EvidenceRunner({ file: process.execPath, args: [fixture, 'success'] }).launch(input), /PI_AGENT_RUNNER_HOST/);
    assert.equal(existsSync(input.dir), false);
  } finally { restore('PI_AGENT_RUNNER_HOST', previous); }
});
for (const failure of ['create', 'run', 'admission'] as const) test(`${failure} 未知或身份错误不重试、不回退、不确认启动`, async () => {
  const input = request(); let calls = 0; let started = false;
  const runner: CommandRunner = { async run(_file, args) {
    calls++;
    if ((failure === 'create' && args[0] === 'workspace') || (failure === 'run' && args[1] === 'run')) throw Error('response lost');
    if (failure === 'admission' && args[1] === 'run') writeFileSync(join(input.dir, 'host-started.json'), JSON.stringify({ taskId: 'unrelated', runId: input.runId, phase: input.phase }));
    return { stdout: JSON.stringify({ result: args[0] === 'workspace' ? { workspace_id: 'wTest' }
      : args[1] === 'list' ? { panes: [{ pane_id: 'wTest:p1' }] } : { type: 'ok' } }), stderr: '' };
  } };
  const evidence = new EvidenceRunner({ file: process.execPath, args: [fixture, 'success'] }, undefined, { kind: 'herdr', runner });
  const launch = { ...input, onStarted() { started = true; } };
  await assert.rejects(evidence.launch(launch), failure === 'admission' ? /identity mismatch/ : /response lost/);
  const count = calls; await assert.rejects(evidence.launch(launch), /EEXIST/);
  assert.equal(calls, count); assert.equal(calls, failure === 'create' ? 1 : 3); assert.equal(started, false);
  assert.equal(existsSync(join(input.dir, 'process.json')), false); assert.equal(existsSync(join(input.dir, 'result.json')), false);
  assert.ok(existsSync(join(input.dir, 'herdr-intent.json')));
});

for (const inHerdr of [false, true]) test(`默认一次性 runner 独立后台运行（主 Pi 在 Herdr 内：${inHerdr}）`, async t => {
  const input = request();
  const previous = Object.fromEntries(['PI_AGENT_RUNNER_HOST', 'HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID']
    .map(key => [key, process.env[key]]));
  delete process.env.PI_AGENT_RUNNER_HOST;
  restore('HERDR_ENV', inHerdr ? '1' : undefined);
  restore('HERDR_PANE_ID', inHerdr ? 'wMain:p1' : undefined);
  restore('HERDR_WORKSPACE_ID', inHerdr ? 'wMain' : undefined);
  const worker = join(input.cwd, 'fixture-worker.mjs');
  writeFileSync(worker, `
    if (Object.keys(process.env).some(key => /^HERDR_/i.test(key))) throw Error('继承了主 Pi 的 Herdr 身份');
    await import(${JSON.stringify(new URL('./fixtures/finite-worker.mjs', import.meta.url).href)});
  `);
  const transport = t.mock.method(systemRunner, 'run', async () => { throw Error('后台 runner 不应调用 Herdr'); });
  let started = false;
  try {
    const runner = new EvidenceRunner({file: process.execPath, args: [worker, 'success']});
    const receipt = await runner.run({...input, onStarted() { started = true; }});
    assert.equal(receipt.exitCode, 0);
    assert.ok(receipt.identity?.creationTime);
    assert.equal(started, true);
    assert.equal(transport.mock.callCount(), 0);
    for (const name of ['herdr-intent.json', 'herdr-host.json', 'host-started.json']) {
      assert.equal(existsSync(join(input.dir, name)), false, name);
    }
  } finally {
    t.mock.restoreAll();
    for (const [key, value] of Object.entries(previous)) restore(key, value);
  }
});
test('缺失 admission 到期仍保留未知且不回退或确认启动', async t => {
  const input = request(); let calls = 0; let started = false;
  const runner: CommandRunner = { async run(_file, args) {
    calls++;
    return { stdout: JSON.stringify({ result: args[0] === 'workspace' ? { workspace_id: 'wTest' }
      : args[1] === 'list' ? { panes: [{ pane_id: 'wTest:p1' }] } : { type: 'ok' } }), stderr: '' };
  } };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  try {
    const evidence = new EvidenceRunner({ file: process.execPath, args: [fixture, 'success'] }, undefined, { kind: 'herdr', runner });
    const rejected = assert.rejects(evidence.launch({ ...input, onStarted() { started = true; } }), /admission unknown/);
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(30_001); await rejected;
    assert.equal(calls, 3); assert.equal(started, false);
    assert.equal(existsSync(join(input.dir, 'process.json')), false);
    assert.equal(existsSync(join(input.dir, 'result.json')), false);
  } finally { t.mock.timers.reset(); }
});
