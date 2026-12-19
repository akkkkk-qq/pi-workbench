import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchInHerdr } from '../src/herdr-run-host.ts';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { systemRunner, type CommandRunner } from '../src/herdr.ts';

test('Herdr admission binds the owned pane and quotes paths without interpolating task text', async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-host-'$ "));
  const calls: string[][] = [];
  const runner: CommandRunner = { async run(_file, args) {
    calls.push(args);
    const result = args[0] === 'workspace' ? { workspace: { workspace_id: 'wTest' } }
      : args[1] === 'list' ? { panes: [{ pane_id: 'wTest:p1' }] } : { type: 'ok' };
    return { stdout: `Pi runtime: test\n${JSON.stringify({ result })}`, stderr: '' };
  } };
  await launchInHerdr({ dir, cwd: dir, taskId: 'goal', runId: 'run', phase: 'coder' }, runner);
  const bound = JSON.parse(readFileSync(join(dir, 'herdr-host.json'), 'utf8'));
  assert.equal(bound.paneId, 'wTest:p1');
  assert.ok(calls[0]!.includes('--no-focus'));
  const command = calls[2]!;
  assert.equal(command[2], bound.paneId);
  const script = Buffer.from(command.at(-1)!, 'base64').toString('utf16le');
  assert.ok(script.includes(dir.replaceAll("'", "''")));
  const count = calls.length;
  await assert.rejects(launchInHerdr({ dir, cwd: dir, taskId: 'goal', runId: 'run', phase: 'coder' }, runner), /EEXIST/);
  assert.equal(calls.length, count, 'retry must not create another workspace');
});

test('an uncertain Herdr response retains intent and never dispatches another worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-unknown-'));
  let calls = 0;
  const runner: CommandRunner = { async run() { calls++; throw Error('response lost'); } };
  const input = { dir, cwd: dir, taskId: 'goal', runId: 'run', phase: 'coder' };
  await assert.rejects(launchInHerdr(input, runner), /response lost/);
  assert.ok(existsSync(join(dir, 'herdr-intent.json')));
  await assert.rejects(launchInHerdr(input, runner), /EEXIST/);
  assert.equal(calls, 1);
});

test('pane admission cannot target an unrelated workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-wrong-pane-'));
  let launches = 0;
  const runner: CommandRunner = { async run(_file, args) {
    if (args[1] === 'run') launches++;
    return { stdout: JSON.stringify({ result: args[0] === 'workspace'
      ? { workspace: { workspace_id: 'wOwned' } } : { panes: [{ pane_id: 'wOther:p1' }] } }), stderr: '' };
  } };
  await assert.rejects(launchInHerdr({ dir, cwd: dir, taskId: 'goal', runId: 'run', phase: 'coder' }, runner), /owned pane/);
  assert.equal(launches, 0);
});

test('visible host retains the actual finite worker receipt and artifact gates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'herdr-supervisor-'));
  const dir = join(root, 'runs', 'run', 'coder');
  const project = join(root, 'project');
  mkdirSync(dir, { recursive: true });
  mkdirSync(project);
  const identity = { taskId: 'goal', runId: 'run', phase: 'coder' as const };
  writeFileSync(join(dir, 'herdr-host.json'), JSON.stringify({ ...identity, paneId: 'wTest:p1' }));
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ ...identity, dir, cwd: project,
    timeoutMs: 15_000, businessPath: join(dir, 'coder-result.json'), command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/finite-worker.mjs', import.meta.url)), 'success'] }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/herdr-run-host.mjs', import.meta.url)), dir],
    { windowsHide: true, stdio: 'pipe' });
  let output = '';
  child.stdout.on('data', bytes => { output += bytes.toString(); });
  const exit = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject); child.once('exit', resolve);
  });
  assert.equal(exit, 0);
  const receipt = new EvidenceRunner().read({ ...identity, dir });
  assert.ok(receipt.identity?.creationTime);
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.artifacts.length, 1);
  assert.match(output, /acceptance and delivery are separate/);
  writeFileSync(receipt.artifacts[0]!.path, 'changed after receipt');
  assert.throws(() => new EvidenceRunner().read({ ...identity, dir }), /Artifact changed/);
});

test('Herdr 宿主旧环境不能覆盖请求绑定的实际任务数据库',async()=>{
  const root=mkdtempSync(join(tmpdir(),'herdr-task-databases-'));
  const dir=join(root,'runs','run','coder');mkdirSync(dir,{recursive:true});
  const project=join(root,'project');mkdirSync(project);
  const input={taskId:'goal',runId:'run',phase:'coder' as const};
  const taskDatabases={workspace:join(root,'work 中文.db'),delivery:join(root,'delivery bound.db')};
  const script=join(root,'worker.mjs');
  writeFileSync(script,`if(process.env.PI_AGENT_WORKSPACE_DB!==${JSON.stringify(taskDatabases.workspace)} || process.env.PI_AGENT_DELIVERY_DB!==${JSON.stringify(taskDatabases.delivery)})throw Error('wrong task database');\nawait import(${JSON.stringify(new URL('./fixtures/finite-worker.mjs',import.meta.url).href)});`);
  writeFileSync(join(dir,'herdr-host.json'),JSON.stringify({...input,paneId:'wTest:p1'}));
  writeFileSync(join(dir,'request.json'),JSON.stringify({...input,dir,cwd:project,timeoutMs:15000,taskDatabases,
    businessPath:join(dir,'coder-result.json'),command:process.execPath,args:[script,'success']}));
  const child=spawn(process.execPath,[fileURLToPath(new URL('../src/herdr-run-host.mjs',import.meta.url)),dir],{
    windowsHide:true,stdio:'ignore',env:{...process.env,PI_AGENT_WORKSPACE_DB:join(root,'wrong-work.db'),PI_AGENT_DELIVERY_DB:join(root,'wrong-delivery.db')}});
  const exit=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
  assert.equal(exit,0);
  const receipt=new EvidenceRunner().read({...input,dir});assert.equal(receipt.exitCode,0);
});

test('Windows Herdr launches an isolated finite worker in its owned pane',
  { skip: process.env.WORK_PI_HERDR_SMOKE !== '1' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'herdr-live-host-'));
    const dir = join(root, 'runs', 'run', 'coder');
    const project = join(root, 'project');
    mkdirSync(dir, { recursive: true }); mkdirSync(project);
    const input = { taskId: 'smoke-goal', runId: 'smoke-run', phase: 'coder' as const, dir, cwd: project };
    const previousHost = process.env.PI_AGENT_RUNNER_HOST;
    const previousCli = process.env.PI_CLI_PATH;
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = join(root, '.pi-agent-joye');
    mkdirSync(agentDir); mkdirSync(join(root, 'launcher')); mkdirSync(join(root, 'config'));
    copyFileSync(fileURLToPath(new URL('../../launcher/common.ps1', import.meta.url)), join(root, 'launcher', 'common.ps1'));
    copyFileSync(fileURLToPath(new URL('../../resolve-pi-runtime.ps1', import.meta.url)), join(root, 'resolve-pi-runtime.ps1'));
    writeFileSync(join(root, 'config', 'workbench.json'), JSON.stringify({ schemaVersion: 1, name: 'isolated smoke' }));
    writeFileSync(join(agentDir, 'local-secrets.env'), 'HERDR_TEST_CONFIG_SENTINEL=loaded-from-isolated-config\n');
    const cli = join(root, 'fixture-cli.mjs');
    writeFileSync(cli, `if (process.env.HERDR_TEST_CONFIG_SENTINEL !== 'loaded-from-isolated-config') throw Error('worker configuration missing');\nawait import(${JSON.stringify(new URL('./fixtures/finite-worker.mjs', import.meta.url).href)});`);
    process.env.PI_AGENT_RUNNER_HOST = 'herdr';
    process.env.PI_CLI_PATH = cli;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    let admitted = false;
    try {
      const receipt = await new EvidenceRunner(undefined, 'test/model').run({ ...input,
        timeoutMs: 15_000, prompt: 'isolated host smoke', onStarted() {
          assert.ok(existsSync(join(dir, 'host-started.json')));
          admitted = true;
        } });
      assert.ok(admitted);
      assert.equal(receipt.exitCode, 0);
      assert.ok(receipt.identity?.creationTime);
      assert.ok(!readFileSync(join(dir, 'request.json'), 'utf8').includes('loaded-from-isolated-config'));
    } finally {
      if (previousHost === undefined) delete process.env.PI_AGENT_RUNNER_HOST;
      else process.env.PI_AGENT_RUNNER_HOST = previousHost;
      if (previousCli === undefined) delete process.env.PI_CLI_PATH;
      else process.env.PI_CLI_PATH = previousCli;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      const path = join(dir, 'herdr-workspace.json');
      // Only close this test's workspace after its finite execution has a final receipt.
      if (existsSync(path) && existsSync(join(dir, 'result.json'))) {
        const { workspaceId } = JSON.parse(readFileSync(path, 'utf8'));
        await systemRunner.run('herdr', ['workspace', 'close', workspaceId], 15_000);
      }
    }
  });

test('a visible host exiting normally cannot turn a failed worker into a successful goal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'herdr-failed-worker-'));
  const dir = join(root, 'runs', 'run', 'coder');
  const project = join(root, 'project');
  mkdirSync(dir, { recursive: true }); mkdirSync(project);
  const input = { taskId: 'goal', runId: 'run', phase: 'coder' as const, dir, cwd: project };
  writeFileSync(join(dir, 'herdr-host.json'), JSON.stringify(input));
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ ...input, timeoutMs: 15_000,
    businessPath: join(dir, 'coder-result.json'), command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/finite-worker.mjs', import.meta.url)), 'failed'] }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/herdr-run-host.mjs', import.meta.url)), dir],
    { windowsHide: true, stdio: 'ignore' });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject); child.once('exit', resolve);
  });
  assert.equal(code, 0, 'supervisor wrote its receipt normally');
  const receipt = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
  assert.equal(receipt.exitCode, 7, 'actual worker exit is retained');
  assert.throws(() => new EvidenceRunner().read(input), /Runner 未成功/);
});
