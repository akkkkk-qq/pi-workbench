import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { EvidenceRunner } from '../src/evidence-runner.ts';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { HerdrClient } from '../src/herdr.ts';
import { GoalMonitor } from '../src/goal-monitor.ts';
import { GoalEvents } from '../src/goal-events.ts';
import { canonicalPath } from '../src/fs-paths.mjs';

function setup(mode = 'success') {
  const root = mkdtempSync(join(tmpdir(), 'finite-run-'));
  const runner = new EvidenceRunner({ file: process.execPath, args: [fileURLToPath(new URL('./fixtures/finite-worker.mjs', import.meta.url)), mode] });
  const protocol = new DeliveryProtocol(join(root, 'state.db'));
  const goal = protocol.createGoal({ title: 'blog', instruction: 'build', acceptance: [{ text: 'page exists' }] });
  const orchestrator = new GoalOrchestrator(protocol, new HerdrClient(), root, join(root, 'runs'), runner);
  return { root, runner, protocol, goal, orchestrator };
}

test('explicit project overrides main Pi home directory before starting a run', async () => {
  const s = setup();
  const project = join(s.root, 'project');
  const runner = { ...s.runner, read: s.runner.read.bind(s.runner), async run(request: import('../src/evidence-runner.ts').RunnerRequest) {
    assert.equal(request.cwd, canonicalPath(project));
    assert.equal(s.protocol.getActiveRun(s.goal.id).workspace, canonicalPath(project));
    throw Error('fixture reached project');
  } };
  try {
    const orchestrator = new GoalOrchestrator(s.protocol, new HerdrClient(), homedir(), join(s.root, 'runs'), runner);
    await assert.rejects(orchestrator.execute(s.goal.id, 10000, project), /fixture reached project/);
  } finally { s.protocol.close(); }
});

test('home directory is rejected without creating an active run', async () => {
  const s = setup();
  try {
    await assert.rejects(s.orchestrator.execute(s.goal.id, 1000, homedir()), /具体项目目录/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'planning');
    assert.equal(s.protocol.getGoal(s.goal.id).activeRunId, null);
  } finally { s.protocol.close(); }
});

test('missing Pi CLI fails before creating a run', async () => {
  const s = setup();
  const previousCli = process.env.PI_CLI_PATH;
  try {
    process.env.PI_CLI_PATH = join(s.root, 'missing-cli.js');
    const orchestrator = new GoalOrchestrator(s.protocol, new HerdrClient(), s.root, join(s.root, 'runs'), new EvidenceRunner());
    await assert.rejects(orchestrator.execute(s.goal.id, 1000), /PI_CLI_PATH/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'planning');
    assert.equal(s.protocol.getGoal(s.goal.id).activeRunId, null);
  } finally {
    if (previousCli === undefined) delete process.env.PI_CLI_PATH; else process.env.PI_CLI_PATH = previousCli;
    s.protocol.close();
  }
});

test('locked project file names its path and preflight failure can retry with a new run', { skip: process.platform !== 'win32', timeout: 20000 }, async () => {
  const s = setup();
  const locked = join(s.root, 'locked.txt');
  writeFileSync(locked, 'locked fixture');
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$handle=[System.IO.File]::Open($env:TEST_LOCK_PATH,[System.IO.FileMode]::Open,[System.IO.FileAccess]::ReadWrite,[System.IO.FileShare]::None); [Console]::WriteLine("READY"); $null=[Console]::ReadLine(); $handle.Dispose()'],
    { windowsHide: true, env: { ...process.env, TEST_LOCK_PATH: locked }, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once('data', data => String(data).includes('READY') ? resolve() : reject(Error(String(data))));
      holder.once('error', reject);
      holder.once('exit', () => reject(Error('lock holder exited before ready')));
    });
    await assert.rejects(s.orchestrator.execute(s.goal.id, 10000), /Baseline file read failed:.*locked.txt/);
    const failed = s.protocol.getActiveRun(s.goal.id);
    const path = join(s.root, 'runs', s.goal.id, failed.id, 'coder', 'result.json');
    const original = readFileSync(path, 'utf8');
    assert.equal(JSON.parse(original).launchAttempted, false);
    assert.equal((await s.orchestrator.recover(s.goal.id)).status, 'rework');
    assert.equal(s.protocol.getGoal(s.goal.id).reworkCount, 0);
    const exited = once(holder, 'exit');
    holder.stdin.end('\n');
    await exited;
    assert.equal((await s.orchestrator.execute(s.goal.id, 10000)).status, 'executed');
    assert.notEqual(s.protocol.getActiveRun(s.goal.id).id, failed.id);
    assert.equal(readFileSync(path, 'utf8'), original);
  } finally { holder.stdin.end(); holder.kill(); s.protocol.close(); }
});

test('finite coder produces exit evidence and stops before main acceptance', async () => {
  const s = setup();
  try {
    assert.equal((await s.orchestrator.execute(s.goal.id, 10000)).status, 'executed');
    const run = s.protocol.getActiveRun(s.goal.id);
    const dir = join(s.root, 'runs', s.goal.id, run.id, 'coder');
    const receipt = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
    assert.equal(receipt.exitCode, 0);
    assert.ok(receipt.identity.creationTime);
    assert.equal(receipt.artifacts.length, 1);
    assert.equal(s.protocol.getGoal(s.goal.id).delivery, null);
    await assert.rejects(s.runner.run({ taskId: s.goal.id, runId: run.id, phase: 'coder', dir, cwd: s.root, prompt: 'again', timeoutMs: 5000 }), /EEXIST/);
    writeFileSync(join(s.root, 'page.html'), 'tampered');
    assert.throws(() => s.runner.read({ taskId: s.goal.id, runId: run.id, phase: 'coder', dir }), /Artifact changed/);
  } finally { s.protocol.close(); }
});

test('background reconciliation leaves acceptance to main and delivers accepted work once', async () => {
  const s = setup();
  const goal = s.protocol.startRun(s.goal.id,'pi-runner',s.root);
  await s.runner.run({taskId:goal.id,runId:goal.activeRunId!,phase:'coder',cwd:s.root,
    dir:join(s.root,'runs',goal.id,goal.activeRunId!,'coder'),prompt:'build',timeoutMs:10000});
  s.protocol.close();
  const db = new DeliveryProtocol(join(s.root,'state.db'));
  const queue = new GoalEvents(join(s.root,'state.db'));
  let sends = 0;
  const monitor = new GoalMonitor(db,new GoalOrchestrator(db,new HerdrClient(),s.root,join(s.root,'runs'),s.runner),queue,
    async id => { sends++; return db.confirmDelivery(id,{channel:'fixture',target:'test',messageId:'1'}); },
    async () => { throw Error('unexpected attention'); });
  try {
    await monitor.tick();
    assert.equal(db.getGoal(goal.id).status,'executed');
    // 验收由主 Agent 在自身会话内完成；夹具直接登记验收结论，后台仍负责真实投递。
    db.recordAcceptanceForFixture(goal.id,true,'夹具已核对 page.html',goal.activeRunId!);
    await monitor.tick(); await monitor.tick();
    assert.equal(db.getGoal(goal.id).status,'delivered');
    assert.equal(sends,1);
    // Awaited: stop() resolves once the in-flight pass is done, and the connections are
    // closed right after — an unawaited stop() would close them under a running pass.
  } finally { await monitor.stop(); queue.close(); db.close(); }
});

for (const mode of ['missing', 'failed', 'wrong', 'unchanged']) {
  test(`rejects ${mode} even when worker settles`, async () => {
    const s = setup(mode);
    if (mode === 'unchanged') writeFileSync(join(s.root, 'page.html'), 'old');
    try {
      await assert.rejects(s.orchestrator.execute(s.goal.id, 10000), /Runner/);
      assert.equal(s.protocol.getGoal(s.goal.id).status, 'needs_reconciliation');
      assert.equal(s.protocol.getGoal(s.goal.id).reworkCount, 0);
      await assert.rejects(s.orchestrator.recover(s.goal.id));
    } finally { s.protocol.close(); }
  });
}

test('legacy Herdr idle cannot substitute for a runner receipt', async () => {
  const s = setup();
  s.protocol.startRun(s.goal.id, 'legacy-coder', s.root);
  try { await assert.rejects(s.orchestrator.recover(s.goal.id), /runner result/); }
  finally { s.protocol.close(); }
});

test('durable cancellation stops owned worker and rejects late submission', async () => {
  const s = setup('hang');
  const work = s.orchestrator.execute(s.goal.id, 10000);
  const rejected = assert.rejects(work, /Runner/);
  try {
    const run = s.protocol.getActiveRun(s.goal.id);
    const dir = join(s.root, 'runs', s.goal.id, run.id, 'coder');
    const deadline = Date.now() + 10000;
    while (!existsSync(join(dir, 'process.json'))) {
      assert.ok(Date.now() < deadline);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(s.orchestrator.cancel(s.goal.id).status, 'cancelling');
    await rejected;
    assert.equal((await s.orchestrator.recover(s.goal.id)).status, 'cancelled');
    assert.throws(() => s.protocol.submitRun(s.goal.id, run.id, { summary: 'late', artifacts: [] }), /当前/);
  } finally { s.protocol.close(); }
});


test('restart recovers durable execution receipt without starting coder again', async () => {
  const s = setup();
  const run = s.protocol.startRun(s.goal.id, 'pi-runner', s.root);
  await s.runner.run({ taskId: s.goal.id, runId: run.activeRunId!, phase: 'coder', cwd: s.root,
    dir: join(s.root, 'runs', s.goal.id, run.activeRunId!, 'coder'), prompt: 'build', timeoutMs: 10000 });
  s.protocol.close();
  const reopened = new DeliveryProtocol(join(s.root, 'state.db'));
  try {
    const orchestrator = new GoalOrchestrator(reopened, new HerdrClient(), s.root, join(s.root, 'runs'), s.runner);
    assert.equal((await orchestrator.recover(s.goal.id)).status, 'executed');
    assert.equal((await orchestrator.execute(s.goal.id, 10000)).status, 'executed');
    assert.equal(reopened.getGoal(s.goal.id).activeRunId, run.activeRunId);
  } finally { reopened.close(); }
});

test('timeout records real termination and cannot pass review', async () => {
  const s = setup('hang');
  try {
    await assert.rejects(s.orchestrator.execute(s.goal.id, 100), /timeout/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'needs_reconciliation');
  } finally { s.protocol.close(); }
});


test('overlapping request cannot change the state owned by the active runner', async () => {
  const s = setup();
  try {
    const first = s.orchestrator.execute(s.goal.id, 10000);
    await assert.rejects(s.orchestrator.execute(s.goal.id, 10000), /不能开始/);
    assert.equal(s.protocol.getGoal(s.goal.id).status, 'running');
    assert.equal((await first).status, 'executed');
  } finally { s.protocol.close(); }
});

test('任务级命令经 Windows 监督器执行，记录实际 argv 且不依赖 Pi CLI', async () => {
  const s=setup(),previous=process.env.PI_CLI_PATH;
  try {
    const goal=s.protocol.createGoal({title:'自选命令',instruction:'生成页面',acceptance:[{text:'页面存在'}],reviewStrategy:'main-pi-review'});
    const launch={command:process.execPath,args:[fileURLToPath(new URL('./fixtures/finite-worker.mjs',import.meta.url)),'success','{prompt_path}']};
    s.protocol.setWorkerLaunch(goal.id,launch);
    process.env.PI_CLI_PATH=join(s.root,'missing-cli.js');
    const orchestrator=new GoalOrchestrator(s.protocol,new HerdrClient(),s.root,join(s.root,'runs'),new EvidenceRunner());
    const result=await orchestrator.execute(goal.id,15000,s.root);
    assert.equal(result.status,'executed');
    const repeated=await orchestrator.launchStage(goal.id,15000,s.root);
    assert.equal(repeated.status,'executed');
    assert.equal(repeated.activeRunId,result.activeRunId);
    assert.equal(existsSync(join(s.root,'runs',goal.id,result.activeRunId!,'reviewer','request.json')),false,'重复推进不能启动 Reviewer 或代替主 Agent 验收');
    const request=JSON.parse(readFileSync(join(s.root,'runs',goal.id,result.activeRunId!,'coder','request.json'),'utf8'));
    assert.equal(request.command,process.execPath);
    assert.equal(request.args.at(-1),request.promptPath);
    assert.equal(existsSync(request.args.at(-1)),true);
    assert.equal(readFileSync(join(s.root,'page.html'),'utf8'),'<h1>WorkPi</h1>');
  } finally {
    if(previous===undefined)delete process.env.PI_CLI_PATH;else process.env.PI_CLI_PATH=previous;
    s.protocol.close();
  }
});
