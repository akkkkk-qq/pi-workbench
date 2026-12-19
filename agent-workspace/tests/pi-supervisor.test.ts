// 监督器进程的隔离集成测试：真实 Windows 子进程 + 假 Pi 子进程，不加载真实 Pi、不调用模型。
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  claimActiveOp,
  ensureControlLayout,
  instancesDir,
  opFilePath,
  readActiveClaim,
  readOp,
  readJsonValue,
  writeJsonAtomic,
  type PiControlInstanceRecord,
  type PiControlOp,
  type PiControlRequest,
} from "../src/pi-control-files.mjs";

const supervisorPath = fileURLToPath(new URL("../src/pi-supervisor.mjs", import.meta.url));
const fakePiPath = fileURLToPath(new URL("./helpers/fake-pi-instance.mjs", import.meta.url));

interface SupervisorRun {
  dir: string;
  proc: ChildProcess;
  exit: Promise<{ code: number | null; signal: string | null }>;
  stop(): Promise<void>;
}

function startSupervisor(options: {
  spec?: Record<string, unknown>;
  commitTimeoutMs?: number;
  readyTimeoutMs?: number;
  exitUnconfirmedMs?: number;
  shutdownTimeoutMs?: number;
  crashRecovery?:boolean;
  pauseCrashBind?:boolean;
  emitSignals?:boolean;
  seed?: (dir: string) => void;
} = {}): SupervisorRun {
  const dir = mkdtempSync(join(tmpdir(), "pi-supervisor-test-"));
  ensureControlLayout(dir);
  options.seed?.(dir);
  const proc = spawn(process.execPath, [
    ...(options.pauseCrashBind?['--import',new URL('./helpers/pause-crash-bind.mjs',import.meta.url).href]:[]),
    ...(options.emitSignals?['--import',new URL('./helpers/emit-supervisor-sigint.mjs',import.meta.url).href]:[]),
    supervisorPath,
    "--node", process.execPath,
    "--pi-entry", fakePiPath,
    "--control-dir", dir,
    "--cwd", dir,
    "--poll-ms", "40",
    "--commit-timeout-ms", String(options.commitTimeoutMs ?? 4_000),
    "--ready-timeout-ms", String(options.readyTimeoutMs ?? 4_000),
    "--exit-unconfirmed-ms", String(options.exitUnconfirmedMs ?? 60_000),
    ...(options.crashRecovery?['--crash-recovery','--recovery-budget','2','--recovery-backoff-ms','40','--recovery-reset']:[]),
    "--",
  ], {
    env: { ...process.env, FAKE_PI_SPEC: JSON.stringify(options.spec ?? {}),
      PI_AGENT_WORKBENCH_INSTANCE_ID: 'fixture-launch', PI_AGENT_WORKBENCH_HEALTH_PATH: join(dir, 'health.json'),
      PI_AGENT_SHUTDOWN_TIMEOUT_MS: String(options.shutdownTimeoutMs ?? 60_000) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    proc.once("exit", (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal }));
  });
  const stderrChunks: Buffer[] = [];
  proc.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  return {
    dir,
    proc,
    exit,
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) {
        // 树终止：测试里必须连带收回假子进程，避免遗留孤儿进程。
        try { execFileSync("taskkill.exe", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" }); } catch { proc.kill(); }
        await exit;
      }
      if (process.env.PI_SUPERVISOR_TEST_DEBUG === "1") {
        process.stderr.write(`--- supervisor stderr (${dir}) ---\n${Buffer.concat(stderrChunks).toString()}\n`);
      }
    },
  };
}

async function waitFor<T>(label: string, timeoutMs: number, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function listInstances(dir: string): PiControlInstanceRecord[] {
  let names: string[] = [];
  try { names = readdirSync(instancesDir(dir)); } catch { return []; }
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJsonValue(join(instancesDir(dir), name)) as PiControlInstanceRecord | undefined)
    .filter((record): record is PiControlInstanceRecord => Boolean(record))
    .sort((left, right) => left.startedAtMs - right.startedAtMs);
}

async function waitForInstance(dir: string, exclude?: string): Promise<PiControlInstanceRecord> {
  return waitFor("实例登记", 15_000, () => {
    const candidates = listInstances(dir).filter((record) => record.instanceId !== exclude);
    return candidates.at(-1);
  });
}

function buildRequest(instance: PiControlInstanceRecord, kind: "new" | "restart", overrides: Partial<PiControlRequest> = {}): PiControlRequest {
  const opId = overrides.opId ?? `op-${Math.random().toString(36).slice(2, 10)}`;
  return {
    version: 1,
    opId,
    kind,
    instanceId: instance.instanceId,
    pid: instance.pid,
    requestedAtMs: Date.now(),
    session: instance.session,
    telegram: { profile: "default", target: { chatId: 424242 }, generation: "gen-test", epoch: 1, idle: true },
    ...overrides,
  };
}

function submitRequest(dir: string, request: PiControlRequest): void {
  const claim = claimActiveOp(dir, { opId: request.opId, instanceId: request.instanceId, nowMs: Date.now() });
  assert.equal(claim.ok, true, "测试应能领取单一操作标记");
  writeJsonAtomic(opFilePath(dir, request.opId, "request"), request);
}

async function waitForOp(dir: string, opId: string, probe: (op: PiControlOp) => boolean, label: string, timeoutMs = 15_000): Promise<PiControlOp> {
  return waitFor(label, timeoutMs, () => {
    const op = readOp(dir, opId);
    // Result publication and claim release are separate atomic filesystem writes.
    // A result is settled only after its own claim is gone; leaked claims still time out.
    return probe(op) && (!op.result || readActiveClaim(dir)?.opId !== opId) ? op : undefined;
  });
}

function commandChild(dir: string, instanceId: string, action: string, code?: number): void {
  const deadline=Date.now()+1000;
  for(;;) {
    try {writeJsonAtomic(join(dir, "fake", `${instanceId}.cmd`), { action, ...(code === undefined ? {} : { code }) });return;}
    catch(error) {
      // The fake child's Windows mailbox can briefly be locked during replacement.
      // Retry only this atomic fixture write, never relaunch or reset a child.
      if(process.platform!=='win32' || !['EPERM','EACCES','EBUSY'].includes((error as NodeJS.ErrnoException).code??'') || Date.now()>=deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
    }
  }
}

async function waitForDone(dir: string, instanceId: string, action: string, timeoutMs = 8_000): Promise<void> {
  await waitFor(`子进程回执 ${action}`, timeoutMs, () => {
    const done = readJsonValue(join(dir, "fake", `${instanceId}.done`)) as { action?: string } | undefined;
    return done?.action === action ? done : undefined;
  });
}

test("supervisor releases a Pi stuck after an explicit shutdown receipt, with a failure exit code", async () => {
  const run = startSupervisor({ shutdownTimeoutMs: 150 });
  try {
    const child = await waitForInstance(run.dir);
    writeJsonAtomic(join(run.dir, 'health.json'), { schemaVersion: 1, instanceId: 'fixture-launch',
      pid: child.pid, observedAt: new Date().toISOString(), lifecycle: 'stopped' });
    const result = await Promise.race([run.exit, new Promise<never>((_, reject) => setTimeout(() => reject(Error('Shutdown remained stuck')), 3000))]);
    assert.equal(result.code, 1, 'forced teardown must not masquerade as normal success');
  } finally { await run.stop(); }
});

test("supervisor ignores another process shutdown receipt", async () => {
  const run = startSupervisor({ shutdownTimeoutMs: 150 });
  try {
    const child = await waitForInstance(run.dir);
    writeJsonAtomic(join(run.dir, 'health.json'), { schemaVersion: 1, instanceId: 'wrong-launch',
      pid: child.pid, observedAt: new Date().toISOString(), lifecycle: 'stopped' });
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal(run.proc.exitCode, null);
    commandChild(run.dir, child.instanceId, 'exit', 0);
    assert.equal((await run.exit).code, 0);
  } finally { await run.stop(); }
});

test("supervisor approves a valid restart, waits for exit, relaunches with the exact session file, and records ready evidence", async () => {
  const run = startSupervisor();
  try {
    const first = await waitForInstance(run.dir);
    const request = buildRequest(first, "restart");
    submitRequest(run.dir, request);
    const approved = await waitForOp(run.dir, request.opId, (op) => op.approval !== undefined, "审批");
    assert.equal(approved.approval?.approved, true);
    assert.equal(readActiveClaim(run.dir)?.opId, request.opId);
    writeJsonAtomic(opFilePath(run.dir, request.opId, "commit"), { version: 1, state: "committing", committedAtMs: Date.now() });
    commandChild(run.dir, first.instanceId, "exit", 0);
    await waitForDone(run.dir, first.instanceId, "exit");

    const relaunch = await waitForOp(run.dir, request.opId, (op) => op.relaunch !== undefined, "替代实例声明");
    assert.equal(relaunch.relaunch?.kind, "restart");
    assert.equal(relaunch.relaunch?.expectedSession, "same");
    assert.equal(relaunch.relaunch?.sessionFile, first.session.sessionFile);

    const second = await waitForInstance(run.dir, first.instanceId);
    assert.notEqual(second.instanceId, first.instanceId);
    assert.equal(second.session.sessionId, first.session.sessionId, "重启必须恢复同一会话身份");
    assert.equal(relaunch.relaunch?.instanceId, second.instanceId);

    commandChild(run.dir, second.instanceId, "ready");
    const finished = await waitForOp(run.dir, request.opId, (op) => op.result !== undefined, "结算");
    assert.equal(finished.result?.outcome, "restarted");
    assert.equal(finished.result?.sessionExpectationViolated, false);
    assert.equal(finished.result?.new?.sessionId, first.session.sessionId);
    assert.equal(finished.result?.new?.sessionArg, first.session.sessionFile, "重启参数必须是精确会话文件");
    assert.equal(finished.result?.new?.readyAtMs !== undefined, true);
    assert.equal(readActiveClaim(run.dir), undefined, "结算后必须释放单一操作标记");
    assert.equal(run.proc.exitCode, null, "监督器在操作完成后仍持有运行中的替代实例");
  } finally {
    await run.stop();
  }
});

test("supervisor relaunches /new without session flags and accepts a different session identity", async () => {
  const run = startSupervisor();
  try {
    const first = await waitForInstance(run.dir);
    const request = buildRequest(first, "new");
    submitRequest(run.dir, request);
    await waitForOp(run.dir, request.opId, (op) => op.approval?.approved === true, "审批");
    writeJsonAtomic(opFilePath(run.dir, request.opId, "commit"), { version: 1, state: "committing", committedAtMs: Date.now() });
    commandChild(run.dir, first.instanceId, "exit", 0);

    const relaunch = await waitForOp(run.dir, request.opId, (op) => op.relaunch !== undefined, "替代实例声明");
    assert.equal(relaunch.relaunch?.expectedSession, "different");
    const second = await waitForInstance(run.dir, first.instanceId);
    assert.notEqual(second.session.sessionId, first.session.sessionId, "新会话必须使用不同的会话身份");
    assert.notEqual(second.session.sessionFile, first.session.sessionFile);
    assert.equal(existsSync(first.session.sessionFile), true, "旧会话文件必须保留");
    commandChild(run.dir, second.instanceId, "ready");
    const finished = await waitForOp(run.dir, request.opId, (op) => op.result !== undefined, "结算");
    assert.equal(finished.result?.outcome, "restarted");
    assert.equal(finished.result?.sessionExpectationViolated, false);
    assert.equal(finished.result?.new?.sessionArg, undefined, "新会话不得携带 --session");
  } finally {
    await run.stop();
  }
});

test("supervisor rejects a foreign instance request, releases the claim, and keeps the current child", async () => {
  const run = startSupervisor();
  try {
    const child = await waitForInstance(run.dir);
    const request = buildRequest(child, "new", { instanceId: "foreign-instance", pid: 999_999 });
    submitRequest(run.dir, request);
    const finished = await waitForOp(run.dir, request.opId, (op) => op.result !== undefined, "结算");
    assert.equal(finished.result?.outcome, "abandoned");
    assert.equal(finished.result?.reason, "foreign_instance_request");
    assert.equal(readActiveClaim(run.dir), undefined);
    assert.equal(existsSync(opFilePath(run.dir, request.opId, "relaunch")), false, "不得为外部实例拉起替代进程");
    assert.equal(listInstances(run.dir).length, 1);
  } finally {
    await run.stop();
  }
});

test("supervisor rejects a restart when the session file cannot be found", async () => {
  const run = startSupervisor();
  try {
    const child = await waitForInstance(run.dir);
    const request = buildRequest(child, "restart", {
      session: { ...child.session, sessionFile: join(run.dir, "does-not-exist.jsonl") },
    });
    submitRequest(run.dir, request);
    const finished = await waitForOp(run.dir, request.opId, (op) => op.result !== undefined, "结算");
    assert.equal(finished.result?.outcome, "rejected");
    assert.equal(finished.result?.code, "session_file_missing");
    assert.equal(finished.approval?.approved, false);
  } finally {
    await run.stop();
  }
});

test("supervisor rejects a pid mismatch", async () => {
  const run = startSupervisor();
  try {
    const child = await waitForInstance(run.dir);
    const request = buildRequest(child, "new", { pid: 999_999 });
    submitRequest(run.dir, request);
    const finished = await waitForOp(run.dir, request.opId, (op) => op.result !== undefined, "结算");
    assert.equal(finished.result?.outcome, "rejected");
    assert.equal(finished.result?.code, "pid_mismatch");
  } finally {
    await run.stop();
  }
});

test("supervisor records exit_unconfirmed, then honors the committed restart when the child exits later", async () => {
  const run = startSupervisor({ spec: { mode: "ignore-exit" }, exitUnconfirmedMs: 1_500 });
  try {
    const first = await waitForInstance(run.dir);
    const request = buildRequest(first, "restart");
    submitRequest(run.dir, request);
    await waitForOp(run.dir, request.opId, (op) => op.approval?.approved === true, "审批");
    writeJsonAtomic(opFilePath(run.dir, request.opId, "commit"), { version: 1, state: "committing", committedAtMs: Date.now() });
    commandChild(run.dir, first.instanceId, "exit", 0);
    await waitForDone(run.dir, first.instanceId, "ignored-exit");
    const unconfirmed = await waitForOp(run.dir, request.opId, (op) => op.result !== undefined, "exit_unconfirmed 结算");
    assert.equal(unconfirmed.result?.outcome, "exit_unconfirmed");
    assert.equal(unconfirmed.result?.reason, "child_still_running");
    assert.equal(readActiveClaim(run.dir), undefined, "未确认退出时释放标记，允许稍后重试");
    assert.equal(listInstances(run.dir).length, 1, "进程未退出前不得启动替代实例");

    commandChild(run.dir, first.instanceId, "force-exit", 0);
    const second = await waitForInstance(run.dir, first.instanceId);
    assert.equal(second.session.sessionId, first.session.sessionId);
    commandChild(run.dir, second.instanceId, "ready");
    const finished = await waitForOp(run.dir, request.opId, (op) => op.result?.outcome === "restarted", "迟到重启结算");
    assert.equal(finished.result?.new?.sessionId, first.session.sessionId);
  } finally {
    await run.stop();
  }
});

test("supervisor reports relaunch_failed and exits with the replacement exit code when the replacement dies before ready", async () => {
  const run = startSupervisor({ spec: { mode: "fail-fast-on-relaunch", exitCode: 9 } });
  try {
    const first = await waitForInstance(run.dir);
    const request = buildRequest(first, "new");
    submitRequest(run.dir, request);
    await waitForOp(run.dir, request.opId, (op) => op.approval?.approved === true, "审批");
    writeJsonAtomic(opFilePath(run.dir, request.opId, "commit"), { version: 1, state: "committing", committedAtMs: Date.now() });
    commandChild(run.dir, first.instanceId, "exit", 0);
    const finished = await waitForOp(run.dir, request.opId, (op) => op.result !== undefined, "结算");
    assert.equal(finished.result?.outcome, "relaunch_failed");
    assert.equal(finished.result?.reason, "replacement_exited_before_ready");
    assert.equal(finished.result?.new?.exit?.exitCode, 9);
    const exit = await run.exit;
    assert.equal(exit.code, 9, "监督器应跟随替代实例的退出码");
  } finally {
    await run.stop();
  }
});

test("supervisor abandons a pre-existing request at startup and never replays it", async () => {
  let seededOpId = "";
  let seededDir = "";
  const run = startSupervisor({
    seed: (dir) => {
      seededDir = dir;
      const opId = "op-orphan-1";
      seededOpId = opId;
      const request: PiControlRequest = {
        version: 1,
        opId,
        kind: "restart",
        instanceId: "ghost-instance",
        pid: 999_999,
        requestedAtMs: Date.now() - 60_000,
        session: { sessionId: "ghost-session", sessionFile: join(dir, "ghost.jsonl"), sessionDir: dir, leafId: null },
        telegram: { profile: "default", target: { chatId: 424242 }, generation: "gen-old", epoch: 1, idle: true },
      };
      claimActiveOp(dir, { opId, instanceId: "ghost-instance", nowMs: Date.now() - 60_000 });
      writeJsonAtomic(opFilePath(dir, opId, "request"), request);
      writeJsonAtomic(opFilePath(dir, opId, "commit"), { version: 1, state: "committing", committedAtMs: Date.now() - 60_000 });
    },
  });
  try {
    const finished = await waitForOp(run.dir, seededOpId, (op) => op.result !== undefined, "启动结算");
    assert.equal(finished.result?.outcome, "abandoned");
    assert.equal(finished.result?.reason, "orphaned_request_at_supervisor_start");
    assert.equal(existsSync(opFilePath(seededDir, seededOpId, "relaunch")), false, "不得为旧请求重启");
    await waitForInstance(run.dir);
    assert.equal(readActiveClaim(run.dir), undefined);
    assert.equal(listInstances(run.dir).length, 1, "只应有本次启动的一个子实例");
  } finally {
    await run.stop();
  }
});

test("child exits with no operation: supervisor exits with the same code", async () => {
  const run = startSupervisor();
  try {
    const child = await waitForInstance(run.dir);
    commandChild(run.dir, child.instanceId, "exit", 5);
    const exit = await run.exit;
    assert.equal(exit.code, 5);
  } finally {
    await run.stop();
  }
});

test('Windows 异常守护仅恢复准确原会话，预算用尽不再创建子实例',async()=>{
  const run=startSupervisor({crashRecovery:true});
  try {
    const first=await waitForInstance(run.dir);
    await waitFor('原Pi出生身份',5000,()=>(readJsonValue(join(run.dir,'crash-recovery-status.json'))?.child as {pid?:number}|undefined)?.pid===first.pid?true:undefined);
    commandChild(run.dir,first.instanceId,'force-exit',7);
    const second=await waitFor('第二实例',10000,()=>listInstances(run.dir).find(item=>item.instanceId!==first.instanceId));
    assert.equal(second.session.sessionFile,first.session.sessionFile);
    assert.equal(second.session.sessionId,first.session.sessionId);
    await waitFor('替代Pi出生身份',5000,()=>(readJsonValue(join(run.dir,'crash-recovery-status.json'))?.child as {pid?:number}|undefined)?.pid===second.pid?true:undefined);
    writeJsonAtomic(join(run.dir,'health.json'),{schemaVersion:1,instanceId:'fixture-launch',pid:second.pid,lifecycle:'ready',sessionReady:true,activity:'idle',telegram:{configured:false}});
    await waitFor('恢复就绪',5000,()=>readJsonValue(join(run.dir,'crash-recovery-status.json'))?.status==='ready'?true:undefined);
    commandChild(run.dir,second.instanceId,'force-exit',8);
    const third=await waitFor('第三实例',10000,()=>listInstances(run.dir).find(item=>![first.instanceId,second.instanceId].includes(item.instanceId)));
    assert.equal(third.session.sessionFile,first.session.sessionFile);
    await waitFor('第三Pi出生身份',5000,()=>(readJsonValue(join(run.dir,'crash-recovery-status.json'))?.child as {pid?:number}|undefined)?.pid===third.pid?true:undefined);
    commandChild(run.dir,third.instanceId,'force-exit',9);
    assert.equal((await run.exit).code,1);
    assert.equal(listInstances(run.dir).length,3);
    const status=readJsonValue(join(run.dir,'crash-recovery-status.json'))!;
    assert.equal(status.attempts,2);assert.equal(status.status,'needs_attention');
  }finally{await run.stop();}
});

test('启用异常守护后正常退出与主动停止标记均不拉起替代进程',async()=>{
  for(const withMarker of [false,true]) {
    const run=startSupervisor({crashRecovery:true});
    try {
      const child=await waitForInstance(run.dir);
      if(withMarker)writeJsonAtomic(join(run.dir,'crash-stop.json'),{instanceId:'fixture-launch',reason:'用户明确停止'});
      commandChild(run.dir,child.instanceId,'force-exit',withMarker?7:0);
      assert.equal((await run.exit).code,0);assert.equal(listInstances(run.dir).length,1);
      assert.equal(readJsonValue(join(run.dir,'crash-recovery-status.json'))!.status,'stopped');
    }finally{await run.stop();}
  }
});

test('父监督器死于 spawn 到 bind 之间时保留未知意图，不制造第二个 Pi',async()=>{
  const run=startSupervisor({crashRecovery:true,pauseCrashBind:true});let orphanPid:number|undefined;
  try {
    const paused=await waitFor('暂停出生绑定',10000,()=>readJsonValue(join(run.dir,'bind-paused.json')));
    orphanPid=Number(paused.pid);assert.ok(Number.isSafeInteger(orphanPid)&&orphanPid>0);
    await waitForInstance(run.dir);
    run.proc.kill('SIGKILL');await run.exit;
    assert.throws(()=>execFileSync(process.execPath,[supervisorPath,'--pi-entry',fakePiPath,'--control-dir',run.dir,'--cwd',run.dir,'--crash-recovery','--recovery-reset','--'],{timeout:5000,windowsHide:true,stdio:'pipe'}),/启动结果未知/);
    assert.equal(listInstances(run.dir).length,1);
  }finally{
    if(orphanPid) {
      // 只终止本测试刚留下的假 Pi；核对父 PID 与准确测试入口，不触碰真实 Pi。
      try {
        execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$p=Get-CimInstance Win32_Process -Filter "ProcessId = ${orphanPid}"; if ($p -and $p.ParentProcessId -eq ${run.proc.pid} -and $p.CommandLine.Contains('${fakePiPath.replace(/'/g,"''")}')) { exit 0 }; exit 1`],{windowsHide:true,stdio:'ignore'});
        execFileSync('taskkill.exe',['/PID',String(orphanPid),'/F'],{windowsHide:true,stdio:'ignore'});
      }catch{}
    }
    await run.stop();
  }
});

test('主动停止优先于已提交 restart，不在停止期间拉起替代实例',async()=>{
  const run=startSupervisor({crashRecovery:true});
  try {
    const first=await waitForInstance(run.dir),request=buildRequest(first,'restart');submitRequest(run.dir,request);
    await waitForOp(run.dir,request.opId,op=>op.approval!==undefined,'审批');
    writeJsonAtomic(opFilePath(run.dir,request.opId,'commit'),{version:1,state:'committing',committedAtMs:Date.now()});
    writeJsonAtomic(join(run.dir,'crash-stop.json'),{instanceId:'fixture-launch',reason:'停止优先'});
    commandChild(run.dir,first.instanceId,'exit',0);
    assert.equal((await run.exit).code,0);assert.equal(listInstances(run.dir).length,1);
  }finally{await run.stop();}
});

test('SIGINT 持久停止优先于已提交 restart，无停止文件也不拉起新 Pi',async()=>{
  const run=startSupervisor({crashRecovery:true,emitSignals:true});
  try {
    const first=await waitForInstance(run.dir),request=buildRequest(first,'restart');submitRequest(run.dir,request);
    await waitForOp(run.dir,request.opId,op=>op.approval!==undefined,'审批');
    writeJsonAtomic(opFilePath(run.dir,request.opId,'commit'),{version:1,state:'committing',committedAtMs:Date.now()});
    writeFileSync(join(run.dir,'test-supervisor-sigint'),'signal');
    await waitFor('SIGINT持久停止',5000,()=>readJsonValue(join(run.dir,'crash-recovery-status.json'))?.stopped===true?true:undefined);
    commandChild(run.dir,first.instanceId,'exit',0);
    assert.equal((await run.exit).code,0);assert.equal(listInstances(run.dir).length,1);
  }finally{await run.stop();}
});

test('自动恢复尚未就绪时显式 new 接管，旧会话等待不污染新会话',async()=>{
  const run=startSupervisor({crashRecovery:true});
  try {
    const first=await waitForInstance(run.dir);
    await waitFor('出生身份',5000,()=>(readJsonValue(join(run.dir,'crash-recovery-status.json'))?.child as {pid?:number}|undefined)?.pid===first.pid?true:undefined);
    commandChild(run.dir,first.instanceId,'force-exit',7);
    const second=await waitForInstance(run.dir,first.instanceId),request=buildRequest(second,'new');submitRequest(run.dir,request);
    await waitForOp(run.dir,request.opId,op=>op.approval!==undefined,'new审批');
    writeJsonAtomic(opFilePath(run.dir,request.opId,'commit'),{version:1,state:'committing',committedAtMs:Date.now()});
    commandChild(run.dir,second.instanceId,'exit',0);
    const third=await waitFor('新会话实例',10000,()=>listInstances(run.dir).find(item=>![first.instanceId,second.instanceId].includes(item.instanceId)));
    assert.notEqual(third.session.sessionId,first.session.sessionId);
    commandChild(run.dir,third.instanceId,'ready');
    await waitForOp(run.dir,request.opId,op=>op.result!==undefined,'new结算');
    writeJsonAtomic(join(run.dir,'health.json'),{schemaVersion:1,instanceId:'fixture-launch',pid:third.pid,lifecycle:'ready',sessionReady:true,activity:'idle',telegram:{configured:false}});
    await new Promise(resolve=>setTimeout(resolve,200));
    assert.notEqual(readJsonValue(join(run.dir,'crash-recovery-status.json'))?.status,'needs_attention');
  }finally{await run.stop();}
});

test("supervisor aborts when the extension never commits", async () => {
  const run = startSupervisor({ commitTimeoutMs: 400 });
  try {
    const child = await waitForInstance(run.dir);
    const request = buildRequest(child, "new");
    submitRequest(run.dir, request);
    const finished = await waitForOp(run.dir, request.opId, (op) => op.result !== undefined, "结算");
    assert.equal(finished.result?.outcome, "aborted");
    assert.equal(finished.result?.reason, "commit_timeout");
    assert.equal(readActiveClaim(run.dir), undefined);
    assert.equal(run.proc.exitCode, null, "未提交时监督器继续持有原实例");
  } finally {
    await run.stop();
  }
});

test("crash recovery becomes ready when embedded Feishu holds ownership + relayActive even if Telegram is offline", async () => {
  const run = startSupervisor({ crashRecovery: true, readyTimeoutMs: 5_000 });
  try {
    const first = await waitForInstance(run.dir);
    await waitFor("原Pi出生身份", 5_000, () => (readJsonValue(join(run.dir, "crash-recovery-status.json"))?.child as { pid?: number } | undefined)?.pid === first.pid ? true : undefined);
    commandChild(run.dir, first.instanceId, "force-exit", 7);
    const second = await waitFor("恢复实例", 10_000, () => listInstances(run.dir).find((item) => item.instanceId !== first.instanceId));
    await waitFor("替代Pi出生身份", 5_000, () => (readJsonValue(join(run.dir, "crash-recovery-status.json"))?.child as { pid?: number } | undefined)?.pid === second.pid ? true : undefined);

    // 先写入 relayActive=false：即使飞书 ownership=held，也必须等待 relayActive=true。
    writeJsonAtomic(join(run.dir, "health.json"), {
      schemaVersion: 1, instanceId: "fixture-launch", pid: second.pid, lifecycle: "ready",
      sessionReady: true, controlRuntime: true, relayActive: false, activity: "idle",
      telegram: { configured: true, ownership: "not_held", transport: "unverified" },
      channels: {
        telegram: { configured: true, ownership: "not_held", transport: "unverified" },
        feishu: { configured: true, mode: "embedded", ownership: "held", transport: "connected" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.notEqual(readJsonValue(join(run.dir, "crash-recovery-status.json"))?.status, "ready", "relayActive=false 时不得提前判定就绪");

    // 飞书持有且 relayActive=true 时，即使 Telegram 未持有也应立刻就绪。
    writeJsonAtomic(join(run.dir, "health.json"), {
      schemaVersion: 1, instanceId: "fixture-launch", pid: second.pid, lifecycle: "ready",
      sessionReady: true, controlRuntime: true, relayActive: true, activity: "idle",
      telegram: { configured: true, ownership: "not_held", transport: "unverified" },
      channels: {
        telegram: { configured: true, ownership: "not_held", transport: "unverified" },
        feishu: { configured: true, mode: "embedded", ownership: "held", transport: "connected" },
      },
    });
    await waitFor("飞书主通道恢复就绪", 5_000, () => readJsonValue(join(run.dir, "crash-recovery-status.json"))?.status === "ready" ? true : undefined);
  } finally {
    await run.stop();
  }
});
