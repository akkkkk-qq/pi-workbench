#!/usr/bin/env node
/**
 * 主 Pi 的受管启动监督器。
 *
 * 只做四件事：持有它自己派生的 Pi 子进程、按控制目录协议审批单次会话控制操作、
 * 在确认子进程真实退出后按操作参数拉起替代实例、核对替代实例的就绪证据。
 * 它从不猜测"最近一次会话"，从不操作不是它派生的进程，也从不在旧进程退出未确认时启动替代实例。
 *
 * 用法：
 *   node pi-supervisor.mjs --node <node.exe> --pi-entry <cli.js> [选项] -- [Pi 参数...]
 * 选项：--control-dir <dir>、--agent-dir <dir>、--cwd <dir>、--poll-ms、--commit-timeout-ms、
 *       --ready-timeout-ms、--exit-unconfirmed-ms
 */
import { spawn,execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {join} from 'node:path';
import {PiCrashRecovery,crashSession} from './pi-crash-recovery.mjs';
import {
  CONTROL_DIR_ENV,
  INSTANCE_ID_ENV,
  SELFTEST_ENV,
  SUPERVISOR_PID_ENV,
  buildRelaunchArgs,
  ensureControlLayout,
  listOpIds,
  opFilePath,
  pruneControlDir,
  readActiveClaim,
  readJsonFile,
  readOp,
  releaseActiveClaim,
  resolveControlDir,
  shortId,
  validateRequest,
  writeJsonAtomic,
  writeSupervisorRecord,
} from "./pi-control-files.mjs";

/** 重启意图已兑现或已明确终止的结果；允许重放一份后到的提交。 */
const RESTART_INTENT_RESULTS = new Set(["aborted", "exit_unconfirmed"]);

function log(message) {
  process.stderr.write(`[pi-supervisor] ${message}\n`);
}

const now = () => Date.now();

function fail(message) {
  log(message);
  process.exit(1);
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 自检入口（仅测试/隔离验证使用）可以是逗号列表：每次拉起替代实例时消耗列表首项，
 * 这样同一段监督器生命周期内可以依次验证 /new 与 /restart。生产环境从不设置该变量。
 */
function shiftSelftest(value) {
  if (!value) return undefined;
  const remaining = String(value).split(",").map((entry) => entry.trim()).filter(Boolean).slice(1);
  return remaining.length > 0 ? remaining.join(",") : undefined;
}

export function parseArgs(argv) {
  const options = {
    nodeExe: process.execPath,
    piEntry: undefined,
    controlDir: undefined,
    agentDir: process.env.PI_CODING_AGENT_DIR,
    cwd: process.cwd(),
    pollMs: 300,
    commitTimeoutMs: 20_000,
    readyTimeoutMs: 90_000,
    exitUnconfirmedMs: 30_000,
    piArgs: [],
    crashRecovery:false,recoveryReset:false,recoveryBudget:3,recoveryBackoffMs:2000,
  };
  const valueFlags = new Map([
    ["--node", "nodeExe"],
    ["--pi-entry", "piEntry"],
    ["--control-dir", "controlDir"],
    ["--agent-dir", "agentDir"],
    ["--cwd", "cwd"],
    ["--poll-ms", "pollMs"],
    ["--commit-timeout-ms", "commitTimeoutMs"],
    ["--ready-timeout-ms", "readyTimeoutMs"],
    ["--exit-unconfirmed-ms", "exitUnconfirmedMs"],
    ['--recovery-budget','recoveryBudget'],['--recovery-backoff-ms','recoveryBackoffMs'],
  ]);
  const numericKeys = new Set(["pollMs", "commitTimeoutMs", "readyTimeoutMs", "exitUnconfirmedMs",'recoveryBudget','recoveryBackoffMs']);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if(token==='--crash-recovery'){options.crashRecovery=true;continue;}
    if(token==='--recovery-reset'){options.recoveryReset=true;continue;}
    if (token === "--") {
      options.piArgs = argv.slice(index + 1);
      break;
    }
    const equals = token.indexOf("=");
    const name = equals === -1 ? token : token.slice(0, equals);
    const key = valueFlags.get(name);
    if (!key) throw new Error(`未知参数：${token}`);
    const raw = equals === -1 ? argv[++index] : token.slice(equals + 1);
    if (raw === undefined) throw new Error(`缺少 ${name} 的值`);
    if (numericKeys.has(key)) {
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) throw new Error(`${name} 需要非负数字`);
      options[key] = value;
    } else {
      options[key] = raw;
    }
  }
  return options;
}

function createState(options, controlDir) {
  return {
    options,
    controlDir,
    /** 当前持有的子进程记录；替换后指向新实例。 */
    current: undefined,
    /** 正在处理的控制操作。 */
    active: undefined,
    exiting: false,
  };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    if (!options.piEntry) throw new Error("缺少 --pi-entry");
    if (!existsSync(options.piEntry)) throw new Error(`Pi 入口不存在：${options.piEntry}`);
  } catch (error) {
    fail(message(error));
    return;
  }
  const controlDir = ensureControlLayout(
    options.controlDir
      ?? process.env[CONTROL_DIR_ENV]
      ?? resolveControlDir(options.agentDir ?? process.cwd()),
  );
  const state = createState(options, controlDir);
  if(options.crashRecovery) {
    try {state.recovery=new PiCrashRecovery(controlDir,{budget:options.recoveryBudget,backoffMs:options.recoveryBackoffMs,reset:options.recoveryReset,statusPath:process.env.PI_AGENT_CRASH_RECOVERY_STATUS_PATH});}
    catch(error){fail(message(error));return;}
  }

  reconcileStartup(state);
  spawnChild(state, options.piArgs, { first: true });

  setInterval(() => heartbeat(state), 2_000).unref?.();
  setInterval(() => {
    try {
      tick(state);
    } catch (error) {
      log(`轮询失败：${message(error)}`);
    }
  }, options.pollMs).unref?.();
  heartbeat(state);

  process.on("SIGINT", () => {
    state.recovery?.stop('用户请求 SIGINT，禁止自动拉起');
    log("收到 SIGINT：继续持有子进程，由子进程自行处理退出");
  });
  process.on("SIGTERM", () => {
    state.recovery?.stop('用户请求监督器停止；子进程归属仍需核查');
    log("收到 SIGTERM：监督器退出；子进程保持运行，不再受管");
    process.exit(0);
  });
  process.on("uncaughtException", (error) => {
    log(`未捕获异常，监督器退出：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exit(1);
  });
}

/* ---------------------------------------------------------------- 子进程 */

function spawnChild(state, piArgs, { first = false } = {}) {
  const { options, controlDir } = state;
  const instanceId = randomUUID();
  const env = {
    ...process.env,
    [CONTROL_DIR_ENV]: controlDir,
    [INSTANCE_ID_ENV]: instanceId,
    [SUPERVISOR_PID_ENV]: String(process.pid),
  };
  const selftest = first ? process.env[SELFTEST_ENV] : shiftSelftest(process.env[SELFTEST_ENV]);
  if (selftest) env[SELFTEST_ENV] = selftest;
  else delete env[SELFTEST_ENV];
  const launchToken=state.recovery?.beginLaunch(instanceId);
  const proc = spawn(options.nodeExe, [options.piEntry, ...piArgs], {
    cwd: options.cwd,
    env,
    stdio: "inherit",
    windowsHide: false,
  });
  const record = { instanceId, proc, pid: proc.pid ?? undefined, args: [...piArgs], spawnedAtMs: now(),launchToken };
  proc.once("error", (error) => {
    if(!proc.pid)state.recovery?.launchFailed(launchToken);
    record.pid = undefined;
    log(`子进程启动失败：${message(error)}`);
    if (state.active) {
      finish(state, state.active.opId, {
        outcome: "relaunch_failed",
        reason: `spawn_error: ${message(error)}`,
        old: state.active.old,
      });
    }
    shutdown(state, 1);
  });
  proc.once("spawn", () => {
    try {state.recovery?.bind(proc.pid,launchToken);state.recovery?.report(state.recoveryAwaiting?'recovering':'watching');}
    catch(error){state.recoveryUnavailable=true;state.recovery?.attention(message(error));}
    log(`已启动 Pi 实例 ${shortId(instanceId)} pid=${proc.pid}（透传参数 ${record.args.length} 项）`);
  });
  proc.once("exit", (code, signal) => onChildExit(state, record, code, signal));
  state.current = record;
  return record;
}

function onChildExit(state, record, code, signal) {
  if (state.exiting) return;
  try {state.recovery?.exited(record.pid,record.launchToken);}catch(error){state.recoveryUnavailable=true;state.recovery?.attention(message(error));}
  if (record.shutdownForced) {
    log('Pi 关闭清理超时，已终止该子进程；任务与投递结果仍需核查。');
    shutdown(state, 1);
    return;
  }
  const evidence = {
    instanceId: record.instanceId,
    pid: record.pid ?? null,
    exitCode: typeof code === "number" ? code : null,
    signal: signal ?? null,
    exitedAtMs: now(),
  };
  log(`Pi 实例 ${shortId(record.instanceId)} 已退出（code=${evidence.exitCode ?? "-"} signal=${evidence.signal ?? "-"}）`);
  if(state.recovery&&(state.recovery.record().stopped||stopRequested(state,record,true))) {
    state.recovery.stop('主动停止优先于已提交的会话替换');
    if(state.active)finish(state,state.active.opId,{outcome:'aborted',reason:'explicit_stop',old:evidence});
    shutdown(state,0);return;
  }

  const active = state.active;
  if (active && active.phase === "awaiting_ready" && record.instanceId === active.replacement?.instanceId) {
    finish(state, active.opId, {
      outcome: "relaunch_failed",
      reason: "replacement_exited_before_ready",
      old: active.old,
      new: { ...active.replacement, exit: evidence },
    });
    shutdown(state, typeof code === "number" ? code : 1);
    return;
  }

  const committed = findCommittedOp(state, record.instanceId);
  if (committed) {
    if (!state.active) {
      state.active = { opId: committed.opId, request: committed.request, phase: "awaiting_ready" };
    }
    state.active.old = evidence;
    state.active.phase = "awaiting_ready";
    log(`按操作 ${shortId(committed.opId)}（${committed.request.kind}）拉起替代实例`);
    spawnReplacement(state, committed);
    return;
  }

  if (state.active) {
    const commitState = readOp(state.controlDir, state.active.opId).commit?.state;
    finish(state, state.active.opId, {
      outcome: "aborted",
      reason: commitState === "aborted" ? "commit_aborted_before_exit" : "child_exited_before_commit",
      old: evidence,
    });
  }
  if(state.recovery&&stopRequested(state,record)){state.recovery.stop('已保存主动停止标记');shutdown(state,0);return;}
  if(state.recovery&&!state.recoveryUnavailable&&typeof code==='number'&&code!==0&&!signal&&!record.shutdownRequestedAt) {
    try {scheduleCrashRecovery(state,record,evidence);return;}
    catch(error){state.recovery.attention(message(error));shutdown(state,1);return;}
  }
  state.recovery?.stop('Pi 正常退出、主动停止或退出意图不明确，未自动重启');
  shutdown(state, typeof code === "number" ? code : 0);
}

function stopRequested(state,record,markerOnly=false) {
  const path=process.env.PI_AGENT_WORKBENCH_STOP_PATH??join(state.controlDir,'crash-stop.json');
  if(existsSync(path)) {
    const marker=readJsonFile(path);
    if(!marker.ok||marker.value?.instanceId===process.env.PI_AGENT_WORKBENCH_INSTANCE_ID) return true;
  }
  if(markerOnly)return false;
  const health=process.env.PI_AGENT_WORKBENCH_HEALTH_PATH&&readJsonFile(process.env.PI_AGENT_WORKBENCH_HEALTH_PATH);
  return health?.ok&&health.value.pid===record.pid&&health.value.instanceId===process.env.PI_AGENT_WORKBENCH_INSTANCE_ID&&health.value.lifecycle==='stopped';
}

function scheduleCrashRecovery(state,record,evidence) {
  if(stopRequested(state,record)){state.recovery.stop('已保存主动停止标记');shutdown(state,0);return;}
  const session=crashSession(state.controlDir,record);
  const plan=state.recovery.prepare(evidence,session);
  log(`异常恢复 ${plan.attempt}/${state.options.recoveryBudget}：等待 ${plan.delayMs}ms，仅恢复已登记的原会话`);
  state.recoveryAwaiting=undefined;
  setTimeout(()=>{
    if(state.exiting)return;
    try {
      if(stopRequested(state,record)||state.recovery.record().stopped){state.recovery.stop('退避期间收到主动停止');shutdown(state,0);return;}
      const args=buildRelaunchArgs(record.args,{kind:'restart',sessionFile:session.sessionFile,sessionDir:session.sessionDir});
      state.recoveryAwaiting={session,deadline:now()+state.options.readyTimeoutMs,bridgeAttempted:false};
      spawnChild(state,args);
    }catch(error){state.recovery.attention(message(error));shutdown(state,1);}
  },plan.delayMs);
}

function checkCrashReady(state) {
  const pending=state.recoveryAwaiting,child=state.current;
  if(!pending||!child||child.proc.exitCode!==null)return;
  const healthPath=process.env.PI_AGENT_WORKBENCH_HEALTH_PATH;
  const result=healthPath&&readJsonFile(healthPath),health=result?.ok?result.value:undefined;
  if(health?.instanceId===process.env.PI_AGENT_WORKBENCH_INSTANCE_ID&&health.pid===child.pid&&health.lifecycle==='ready'&&health.sessionReady===true) {
    try {
      const session=crashSession(state.controlDir,child);
      if(session.sessionId!==pending.session.sessionId||session.sessionFile!==pending.session.sessionFile)throw Error('恢复实例未回到原会话，保留现状待核查');
      // 只要已配置且启用的主通道（Telegram 或内嵌飞书）至少有一个持有 ownership === 'held' 且 relayActive，即判定就绪。
      const telegramState = health.channels?.telegram ?? health.telegram;
      const feishuState = health.channels?.feishu;
      const telegramEnabled = telegramState?.configured === true;
      const feishuEnabled = feishuState?.mode === 'embedded' && feishuState?.configured === true;
      const anyChannelEnabled = telegramEnabled || feishuEnabled;
      const anyChannelHeld = (telegramEnabled && telegramState?.ownership === 'held')
        || (feishuEnabled && feishuState?.ownership === 'held');
      const relayReady = health.relayActive === true || (health.relayActive === undefined && !health.channels);
      if (!anyChannelEnabled || (anyChannelHeld && relayReady)) {
        state.recovery.ready();
        state.recoveryAwaiting = undefined;
        return;
      }
      if(telegramEnabled&&!pending.bridgeAttempted&&health.activity==='idle'&&process.env.HERDR_ENV==='1'&&process.env.WORK_PI_MAIN_SESSION==='default'&&process.env.HERDR_PANE_ID) {
        pending.bridgeAttempted=true;
        // 与主入口相同：空闲时只发送一次原生连接命令，不强制接管其他 Telegram owner。
        execFileSync(join(state.options.cwd,'herdr','herdr.exe'),['--session','default','pane','run',process.env.HERDR_PANE_ID,'/telegram-connect'],{windowsHide:true,timeout:10000,stdio:'ignore'});
      }
    }catch(error){if(!pending.reported){pending.reported=true;state.recovery.attention(message(error));}}
  }
  if(now()>pending.deadline&&!pending.timeoutReported) {pending.timeoutReported=true;state.recovery.attention('恢复实例就绪或主通道所有权未证实；保留进程，不循环重启');}
}

function findCommittedOp(state, instanceId) {
  const candidates = listOpIds(state.controlDir)
    .map((opId) => readOp(state.controlDir, opId))
    .filter((op) => op.request?.instanceId === instanceId && op.commit?.state === "committing")
    .filter((op) => {
      const outcome = op.result?.outcome;
      return !outcome || RESTART_INTENT_RESULTS.has(outcome);
    })
    .sort((left, right) => (right.commit?.committedAtMs ?? 0) - (left.commit?.committedAtMs ?? 0));
  if (state.active) {
    const preferred = candidates.find((op) => op.opId === state.active.opId);
    if (preferred) return preferred;
  }
  return candidates[0];
}

function spawnReplacement(state, op) {
  // 显式 /new、/restart 接管后不再沿旧自动恢复会话判断就绪。
  state.recoveryAwaiting=undefined;
  const args = buildRelaunchArgs(state.options.piArgs, {
    kind: op.request.kind,
    sessionFile: op.request.session?.sessionFile,
    sessionDir: op.request.session?.sessionDir,
  });
  const replacement = spawnChild(state, args);
  if (!state.active) {
    state.active = { opId: op.opId, request: op.request, phase: "awaiting_ready" };
  }
  const expectedSession = op.request.session?.sessionId;
  writeJsonAtomic(opFilePath(state.controlDir, op.opId, "relaunch"), {
    version: 1,
    instanceId: replacement.instanceId,
    pid: replacement.pid ?? 0,
    opId: op.opId,
    kind: op.request.kind,
    spawnedAtMs: replacement.spawnedAtMs,
    expectedSession: op.request.kind === "restart" ? "same" : "different",
    sessionId: op.request.session?.sessionId,
    sessionFile: op.request.session?.sessionFile,
    sessionDir: op.request.session?.sessionDir,
  });
  state.active.replacement = {
    instanceId: replacement.instanceId,
    pid: replacement.pid,
    spawnedAtMs: replacement.spawnedAtMs,
    // 记录实际传给 --session 的取值（精确会话文件路径），供审计核对。
    sessionArg: op.request.kind === "restart" ? op.request.session.sessionFile : null,
    sessionDir: op.request.session?.sessionDir,
  };
  state.active.readyDeadlineMs = now() + state.options.readyTimeoutMs;
}

/* ------------------------------------------------------------ 操作状态机 */

function reconcileStartup(state) {
  const { controlDir } = state;
  try {
    pruneControlDir(controlDir);
  } catch (error) {
    log(`清理旧记录失败：${message(error)}`);
  }
  for (const opId of listOpIds(controlDir)) {
    const op = readOp(controlDir, opId);
    if (!op.request || op.result) continue;
    writeResult(state, opId, {
      outcome: "abandoned",
      reason: "orphaned_request_at_supervisor_start",
    });
    log(`操作 ${shortId(opId)} 在上次监督器运行中未结算，已标记 abandoned（不会重放）`);
  }
  const claim = readActiveClaim(controlDir);
  if (claim) {
    releaseActiveClaim(controlDir, claim.opId);
    log(`清理遗留的单一操作标记（${shortId(claim.opId)}）`);
  }
}

function tick(state) {
  if (state.exiting) return;
  checkRequestedShutdown(state);
  reconcileActive(state);
  if (state.active?.phase === "awaiting_ready") checkReady(state);
  checkDeadlines(state);
  checkCrashReady(state);
}

/** Only a bound explicit shutdown receipt enables this guard; idle and missing heartbeats do not. */
function checkRequestedShutdown(state) {
  const child = state.current;
  const healthPath = process.env.PI_AGENT_WORKBENCH_HEALTH_PATH;
  const bootId = process.env.PI_AGENT_WORKBENCH_INSTANCE_ID;
  if (!child?.pid || !healthPath || !bootId || state.active || child.shutdownForced) return;
  const result = readJsonFile(healthPath);
  const receipt = result.ok ? result.value : undefined;
  const observed = Date.parse(receipt?.observedAt);
  if (receipt?.schemaVersion !== 1 || receipt.instanceId !== bootId || receipt.pid !== child.pid ||
      receipt.lifecycle !== 'stopped' || !Number.isFinite(observed) || observed < child.spawnedAtMs || observed > now() + 2000) {
    child.shutdownRequestedAt = undefined;
    return;
  }
  if (!child.shutdownRequestedAt) {
    child.shutdownRequestedAt = now();
    log('Pi 已请求退出，等待清理完成（最多 60 秒）。');
  }
  const configured = Number(process.env.PI_AGENT_SHUTDOWN_TIMEOUT_MS);
  const timeout = Number.isFinite(configured) && configured > 0 && configured <= 60_000 ? configured : 60_000;
  if (now() - child.shutdownRequestedAt < timeout) return;
  child.shutdownForced = true;
  // Kill only the Pi we spawned. Do not recursively terminate detached delivery workers.
  if (!child.proc.kill('SIGKILL')) {
    child.shutdownForced = false;
    log('Pi 关闭超时且终止请求失败；保留不确定状态，不启动替代实例。');
  }
}

function reconcileActive(state) {
  const { controlDir } = state;
  const active = state.active;
  if (!active) {
    const claim = readActiveClaim(controlDir);
    if (!claim) return;
    const op = readOp(controlDir, claim.opId);
    if (!op.request) {
      if (now() - (claim.claimedAtMs ?? 0) > 60_000) releaseActiveClaim(controlDir, claim.opId);
      return;
    }
    if (op.result) {
      releaseActiveClaim(controlDir, claim.opId);
      return;
    }
    const child = state.current;
    if (!child?.instanceId || op.request.instanceId !== child.instanceId) {
      writeResult(state, claim.opId, { outcome: "abandoned", reason: "foreign_instance_request" });
      releaseActiveClaim(controlDir, claim.opId);
      return;
    }
    const validation = validateRequest(op.request);
    if (!validation.ok) {
      rejectOp(state, claim.opId, "invalid_request", (validation.errors ?? []).join("；"));
      return;
    }
    if (op.request.pid !== child.pid) {
      rejectOp(state, claim.opId, "pid_mismatch", `请求 pid=${op.request.pid}，当前子进程 pid=${child.pid}`);
      return;
    }
    if (op.request.kind === "restart") {
      const file = op.request.session?.sessionFile;
      let usable = false;
      try {
        usable = existsSync(file) && statSync(file).isFile();
      } catch {
        usable = false;
      }
      if (!usable) {
        rejectOp(state, claim.opId, "session_file_missing", `找不到会话文件：${file}`);
        return;
      }
    }
    writeJsonAtomic(opFilePath(controlDir, claim.opId, "approval"), {
      version: 1, approved: true, decidedAtMs: now(), supervisorPid: process.pid,
    });
    state.active = {
      opId: claim.opId,
      request: op.request,
      phase: "awaiting_commit",
      commitDeadlineMs: now() + state.options.commitTimeoutMs,
    };
    log(`已批准操作 ${shortId(claim.opId)}（${op.request.kind}），等待提交`);
    return;
  }

  if (active.phase === "awaiting_commit") {
    const op = readOp(controlDir, active.opId);
    if (!op.commit) {
      if (now() > active.commitDeadlineMs) {
        finish(state, active.opId, { outcome: "aborted", reason: "commit_timeout" });
      }
      return;
    }
    if (op.commit.state === "aborted") {
      finish(state, active.opId, { outcome: "aborted", reason: op.commit.reason ?? "extension_aborted" });
      return;
    }
    active.phase = "awaiting_exit";
    active.committedAtMs = op.commit.committedAtMs ?? now();
    active.exitDeadlineMs = now() + state.options.exitUnconfirmedMs;
    log(`操作 ${shortId(active.opId)} 已提交，等待子进程退出确认`);
  }
}

function rejectOp(state, opId, code, reason) {
  writeJsonAtomic(opFilePath(state.controlDir, opId, "approval"), {
    version: 1, approved: false, decidedAtMs: now(), supervisorPid: process.pid, code, reason,
  });
  writeResult(state, opId, { outcome: "rejected", code, reason });
  releaseActiveClaim(state.controlDir, opId);
  log(`已拒绝操作 ${shortId(opId)}：${code}（${reason}）`);
}

function checkDeadlines(state) {
  const active = state.active;
  if (!active) return;
  if (active.phase === "awaiting_exit" && now() > active.exitDeadlineMs) {
    writeResult(state, active.opId, {
      outcome: "exit_unconfirmed",
      reason: "child_still_running",
      old: {
        instanceId: active.request.instanceId,
        pid: active.request.pid,
        exitCode: null,
        signal: null,
        exitedAtMs: null,
      },
    });
    releaseActiveClaim(state.controlDir, active.opId);
    state.active = undefined;
    log(`操作 ${shortId(active.opId)}：提交后子进程仍未退出，记录 exit_unconfirmed 并释放单一操作标记`);
  }
}

function checkReady(state) {
  const active = state.active;
  if (!active?.replacement) return;
  const ready = readJsonFile(opFilePath(state.controlDir, active.opId, "ready")).value;
  if (ready) {
    if (ready.instanceId !== active.replacement.instanceId) return;
    if (ready.pid !== active.replacement.pid) {
      if (!state.reportedReadyMismatch) {
        state.reportedReadyMismatch = new Set();
      }
      if (!state.reportedReadyMismatch.has(active.opId)) {
        state.reportedReadyMismatch.add(active.opId);
        log(`操作 ${shortId(active.opId)}：就绪记录 pid=${ready.pid} 与替代实例 pid=${active.replacement.pid} 不符，忽略`);
      }
      return;
    }
    const expectedSession = active.request.session?.sessionId;
    const actualSession = ready.session?.sessionId;
    const matches = active.request.kind === "restart"
      ? actualSession === expectedSession
      : typeof actualSession === "string" && actualSession !== expectedSession;
    finish(state, active.opId, {
      outcome: "restarted",
      old: active.old,
      new: {
        instanceId: active.replacement.instanceId,
        pid: active.replacement.pid,
        spawnedAtMs: active.replacement.spawnedAtMs,
        sessionArg: active.replacement.sessionArg ?? undefined,
        sessionDir: active.replacement.sessionDir,
        readyAtMs: ready.readyAtMs,
        sessionId: actualSession,
        leafId: ready.session?.leafId ?? null,
        bridge: ready.bridge?.present === true,
      },
      sessionExpectationViolated: !matches,
      readyUnverified: ready.bridge?.present !== true,
    });
    return;
  }
  if (now() > active.readyDeadlineMs) {
    finish(state, active.opId, {
      outcome: "restarted",
      reason: "ready_timeout",
      old: active.old,
      new: {
        instanceId: active.replacement.instanceId,
        pid: active.replacement.pid,
        spawnedAtMs: active.replacement.spawnedAtMs,
        sessionArg: active.replacement.sessionArg ?? undefined,
        sessionDir: active.replacement.sessionDir,
      },
      readyUnverified: true,
    });
  }
}

function writeResult(state, opId, partial) {
  writeJsonAtomic(opFilePath(state.controlDir, opId, "result"), {
    version: 1,
    decidedAtMs: now(),
    supervisorPid: process.pid,
    ...partial,
  });
}

function finish(state, opId, partial) {
  writeResult(state, opId, partial);
  releaseActiveClaim(state.controlDir, opId);
  state.active = undefined;
  log(`操作 ${shortId(opId)} 结算：${partial.outcome}${partial.reason ? `（${partial.reason}）` : ""}`);
}

function heartbeat(state) {
  const child = state.current;
  if (!child?.instanceId) return;
  try {
    writeSupervisorRecord(state.controlDir, {
      instanceId: child.instanceId,
      supervisorPid: process.pid,
      childPid: child.pid ?? 0,
      childInstanceId: child.instanceId,
      startedAtMs: child.spawnedAtMs,
      heartbeatAtMs: now(),
      controlDir: state.controlDir,
      entry: state.options.piEntry,
    });
  } catch (error) {
    log(`写入监督器登记失败：${message(error)}`);
  }
}

function shutdown(state, code) {
  if (state.exiting) return;
  state.exiting = true;
  state.recovery?.close();
  log(`监督器退出（code=${code}）`);
  process.exit(typeof code === "number" ? code : 0);
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly || process.env.PI_SUPERVISOR_FORCE_MAIN === "1") {
  main();
}
