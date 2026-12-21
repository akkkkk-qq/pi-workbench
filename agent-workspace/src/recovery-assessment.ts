import {executionStageNames,executionIdentityNames} from './execution-stop.ts';
// 只读的恢复评估：监控、状态页、`/recovergoal` 与工具共用同一个判断。
//
// 它回答“当前证据支持什么下一步”，而不是“有没有收据”。超时收据是退出证据，不是成功收据；
// 只有退出已核实、停止已证实、授权与预算允许时才允许登记续作。评估是快照，不是永久授权：
// 提交处置与真正启动前都由协议事务重新校验证据指纹。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { DeliveryProtocol, RecoverySupport, RunOrigin } from './delivery-protocol.ts';
import { readRunnerExit, type RunnerExitFact } from './evidence-runner.ts';
import { observeProcessIdentity, provedGone, systemProcessSnapshot, type DescendantProbe, type ProcessIdentity, type ProcessObservation, type ProcessProbe } from './process-identity.ts';

export const RECOVERY_ASSESSMENT_VERSION = 1;

export type RecoveryAction =
  /** 目标已到终态，恢复不适用。 */
  | 'terminal'
  /** 取消协议优先。 */
  | 'cancelling'
  /** 该目标的正常路径（待执行、待验收、返工）不适用中断核查。 */
  | 'not-applicable'
  /** 当前 run 成功收据有效：走原提交/验收路径。 */
  | 'submit-success'
  /** 已证实启动前失败：走原启动前恢复路径。 */
  | 'preflight-retry'
  /** 超时收据有效，但旧执行停止尚未核实。 */
  | 'await-stop-proof'
  /** 超时退出已核实：交主 Agent 核查并登记续作。 */
  | 'handoff-check'
  /** 已登记续作意图，等待执行容量。 */
  | 'continuation-pending'
  /** 续作 run 已启动。 */
  | 'continuation-running'
  /** 主 Agent 已核查并选择等待指定证据。 */
  | 'await-evidence'
  /** 主 Agent 已核查并升级给用户决定。 */
  | 'escalated'
  /** 续作次数或时间预算已耗尽：一次明确升级，不再循环。 */
  | 'budget-exhausted'
  /** 收据缺失、损坏、身份不符或属于本轮不支持自动续作的失败。 */
  | 'blocked-evidence';

export interface RecoveryPartialFile { path: string; sha256: string; size: number; modifiedAt: string }

export interface RecoveryFacts {
  goalId: string; status: string; activeRunId: string | null;
  runId: string | null; runStatus: string | null; agent: string | null;
  origin: RunOrigin | null; parentRunId: string | null;
  workspace: string | null;
  hasCoderLaunch: boolean; coderExit: RunnerExitFact | null; coderExitError: string | null;
  storedEvidence: boolean;
  executionOwned: boolean;
  worker: ProcessObservation | null;
  supervisor: ProcessObservation | null;
  childrenAlive: Array<{ pid: number; creationTime: string | null }>;
  childrenError?: string | null;
  /** 子进程探针存在但查询失败；与“没有配置探针”区分，只有前者属于暂时读不到。 */
  childrenProbeFailed?: boolean;
  /** 原指令或验收要求变化后，旧核查和续作意图均失效。 */
  goalRevision?: string;
  checkRevision?: number;
  partialFiles: RecoveryPartialFile[];
  partialFilesSkipped: number;
  artifactProblem: string | null;
  support: RecoverySupport;
  requestTimeoutMs: number;
  continuation: { pending: boolean; startedRunId: string | null } | null;
  /** 同一证据版本上已有的核查处置；证据变化后自动失效。 */
  lastCheck: { fingerprint: string; disposition: string; findings: string; nextInstruction: string } | null;
  externalEffectSignals: string[];
}

export interface RecoveryAssessment {
  version: 1;
  goalId: string;
  status: string;
  runId: string | null;
  runStatus: string | null;
  agent: string | null;
  origin: RunOrigin | null;
  workspace: string | null;
  action: RecoveryAction;
  /** 推荐动作现在是否可执行；false 时 `blockers` 说明缺什么。 */
  executable: boolean;
  blockers: string[];
  summary: string;
  nextAction: string;
  fingerprint: string;
  exit: {
    path: string; reason: string; process: string; verdict: string;
    exitCode: number | null; businessOk: boolean; sha256: string;
  } | null;
  partialFiles: RecoveryPartialFile[];
  partialFilesSkipped: number;
  support: RecoverySupport;
  requestTimeoutMs: number;
  externalEffectSignals: string[];
  /** 进程/子进程探针本身失败：证据暂时读不到，指纹差异不能当作主体变更或停止证明。 */
  processEvidenceUnknown: boolean;
}

/** 继承文件上限：评估会被监控每个 tick 调用，必须对读取量设界。 */
const MAX_INHERIT_FILES = 100;
const MAX_INHERIT_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export function assessRecovery(facts: RecoveryFacts): RecoveryAssessment {
  const blockers: string[] = [];
  const base: Omit<RecoveryAssessment, 'action' | 'executable' | 'blockers' | 'summary' | 'nextAction'> = {
    version: RECOVERY_ASSESSMENT_VERSION,
    goalId: facts.goalId, status: facts.status, runId: facts.runId, runStatus: facts.runStatus,
    agent: facts.agent, origin: facts.origin, workspace: facts.workspace,
    partialFiles: facts.partialFiles, partialFilesSkipped: facts.partialFilesSkipped,
    support: facts.support, requestTimeoutMs: facts.requestTimeoutMs,
    externalEffectSignals: facts.externalEffectSignals,
    processEvidenceUnknown: Boolean(facts.worker?.probeFailed || facts.supervisor?.probeFailed || facts.childrenProbeFailed),
    exit: facts.coderExit ? {
      path: facts.coderExit.path, reason: facts.coderExit.reason, process: facts.coderExit.process,
      verdict: facts.coderExit.verdict, exitCode: facts.coderExit.exitCode,
      businessOk: facts.coderExit.businessOk, sha256: facts.coderExit.sha256,
    } : null,
    fingerprint: fingerprintOf(facts),
  };

  if (['delivered', 'cancelled', 'abandoned'].includes(facts.status)) {
    return { ...base, action: 'terminal', executable: false, blockers: [], summary: '目标已到终态', nextAction: '不重新执行；历史证据保持不变。' };
  }
  if (facts.status === 'cancelling') {
    return { ...base, action: 'cancelling', executable: false, blockers: [], summary: '取消进行中', nextAction: '使用原取消协议核对退出收据，不登记续作。' };
  }
  if (facts.continuation?.pending) {
    return { ...base, action: 'continuation-pending', executable: true, blockers: [], summary: '已登记基础设施续作，等待执行容量',
      nextAction: '后台按续作记录启动同一目标的新 run；不要重复派单。' };
  }
  if (facts.continuation?.startedRunId && facts.runId === facts.continuation.startedRunId) {
    return { ...base, action: 'continuation-running', executable: false, blockers: [], summary: '续作 run 已启动',
      nextAction: '等待续作 run 的退出收据；不重复启动。' };
  }
  if (['planning', 'accepted', 'blocked', 'rework'].includes(facts.status)) {
    return { ...base, action: 'not-applicable', executable: false, blockers: [], summary: `状态 ${facts.status} 走原协议`,
      nextAction: facts.status === 'planning' ? '尚未执行。' : facts.status === 'blocked' ? 'blocked 走原人工决定路径。' : facts.status === 'rework' ? '业务返工走原返工路径。' : '等待投递。' };
  }
  if (!facts.runId || !facts.agent) {
    return { ...base, action: 'not-applicable', executable: false, blockers: [], summary: '目标没有活动运行', nextAction: '尚未执行。' };
  }
  if (facts.runStatus === 'verifying') {
    return { ...base, action: 'not-applicable', executable: false, blockers: [], summary: '验收阶段中断',
      nextAction: '验收统一由主 Agent 完成；本节不处理验收中断，保留当前证据待核对。' };
  }
  if (facts.agent !== 'pi-runner') {
    blockers.push('非 pi-runner 运行没有有限退出收据协议');
    return { ...base, action: 'blocked-evidence', executable: false, blockers, summary: '执行来源不支持自动续作', nextAction: '人工核查或使用该来源自己的控制入口。' };
  }
  if (facts.storedEvidence) {
    return { ...base, action: 'not-applicable', executable: false, blockers: [], summary: '当前 run 已有提交证据',
      nextAction: '走原提交/验收/返工路径，不需要中断核查。' };
  }
  if (!facts.hasCoderLaunch) {
    blockers.push('没有 Coder 启动记录（request.json 缺失）');
    return { ...base, action: 'blocked-evidence', executable: false, blockers, summary: '缺少启动证据',
      nextAction: '不能用收据推成功或安全重跑；需人工核对或按“未执行”关闭。' };
  }
  if (!facts.coderExit) {
    blockers.push(facts.coderExitError ?? '缺少 Coder 退出收据');
    return { ...base, action: 'blocked-evidence', executable: false, blockers, summary: '缺少退出收据',
      nextAction: '保留不确定性；等待迟到收据，不能用 Herdr 状态或界面结束代替。' };
  }
  const exit = facts.coderExit;
  if (exit.businessOk) {
    if (facts.artifactProblem) {
      blockers.push(facts.artifactProblem);
      return { ...base, action: 'blocked-evidence', executable: false, blockers, summary: '成功收据存在但产物已变化',
        nextAction: '旧验收失效；核对变化后按原协议处理，不把旧收据当成功。' };
    }
    return { ...base, action: 'submit-success', executable: true, blockers, summary: '成功收据有效',
      nextAction: '恢复提交并进入原验收路径。' };
  }
  if (exit.reason === 'preflight_error' && exit.launchAttempted === false && !exit.identity) {
    return { ...base, action: 'preflight-retry', executable: true, blockers, summary: '已证实启动前失败',
      nextAction: '走原启动前恢复路径；新 run 从零开始。' };
  }
  if (exit.reason === 'cancelled' || exit.process === 'cancelled') {
    return { ...base, action: 'cancelling', executable: false, blockers, summary: '退出原因为取消',
      nextAction: '使用原取消协议确认停止，不登记续作。' };
  }
  if (exit.reason === 'timeout' || exit.process === 'timeout') {
    // 超时标签不是退出证明；收据必须明确描述同一个已记录的 worker 及其退出结果。
    const receiptIdentity = exit.identity;
    const workerIdentity = facts.worker?.claimed;
    const validTime = (time: string | null | undefined) => typeof time === 'string' && Number.isFinite(Date.parse(time));
    if (!receiptIdentity || !Number.isInteger(receiptIdentity.pid) || receiptIdentity.pid <= 0 || !validTime(receiptIdentity.creationTime) ||
        !workerIdentity || receiptIdentity.pid !== workerIdentity.pid || !validTime(workerIdentity.creationTime) ||
        Date.parse(receiptIdentity.creationTime!) !== Date.parse(workerIdentity.creationTime!)) blockers.push('超时收据身份缺失或与 worker 停止证明不一致');
    if (!Number.isInteger(exit.exitCode) && !(typeof exit.signal === 'string' && exit.signal.trim())) blockers.push('超时收据没有明确退出码或终止信号');
    if (blockers.length) return {...base, action:'blocked-evidence', executable:false, blockers, summary:'超时收据与停止证据不完整或矛盾', nextAction:'保留原始证据并核查，不登记或启动续作。'};
    const check = facts.lastCheck && facts.lastCheck.fingerprint === base.fingerprint ? facts.lastCheck : null;
    if (check?.disposition === 'escalate') {
      return { ...base, action: 'escalated', executable: false, blockers: [], summary: '主 Agent 已核查并升级给用户决定',
        nextAction: `等待用户决定：${check.findings || '核查结论未写明原因'}` };
    }
    if (check?.disposition === 'wait') {
      return { ...base, action: 'await-evidence', executable: false, blockers: [], summary: '主 Agent 已核查，等待指定证据',
        nextAction: check.nextInstruction || '等待核查记录指定的证据；证据变化后会重新回流。' };
    }
    if (facts.executionOwned) blockers.push('仍有进程持有执行租约');
    if (!facts.worker) blockers.push('缺少 worker 进程身份记录，无法核实停止');
    else if (!provedGone(facts.worker)) blockers.push(`worker 停止未证实：${facts.worker.detail}`);
    if (!facts.supervisor) blockers.push('缺少监督器身份记录，无法证明执行已停止');
    else if (!provedGone(facts.supervisor)) blockers.push(`监督器停止未证实：${facts.supervisor.detail}`);
    if (facts.childrenAlive.length) blockers.push(`worker 仍有直接子进程在运行：${facts.childrenAlive.map(item => item.pid).join('、')}`);
    if (facts.childrenError) blockers.push(`子进程停止无法核实：${facts.childrenError}`);
    if (blockers.length) {
      return { ...base, action: 'await-stop-proof', executable: false, blockers, summary: '超时退出收据有效，但旧执行停止尚未核实',
        nextAction: '保持不确定性，先核实旧执行停止；不能据此登记续作。' };
    }
    // 次数或累计时间预算耗尽时只升级一次，不进入核查/续作循环。
    const exhausted = facts.support.max <= 0 || facts.support.count >= facts.support.max ||
      (facts.support.cumulativeLimitMs > 0 && facts.support.spentMs + facts.requestTimeoutMs > facts.support.cumulativeLimitMs);
    if (exhausted) {
      return { ...base, action: 'budget-exhausted', executable: false, blockers, summary: '执行超时且停止已核实，但续作次数或时间预算已用尽',
        nextAction: `已尝试 ${facts.support.count}/${facts.support.max} 次基础设施续作，累计 ${Math.round(facts.support.spentMs / 1000)}s；需要用户决定是否继续或新开目标。` };
    }
    return { ...base, action: 'handoff-check', executable: true, blockers, summary: '执行超时且停止已核实，阶段文件已保留',
      nextAction: '交可信主 Agent 核查部分成果与缺项，再由协议登记同一目标的新 run。' };
  }
  blockers.push(`退出原因为 ${exit.reason}${exit.error ? `：${exit.error}` : ''}`);
  return { ...base, action: 'blocked-evidence', executable: false, blockers, summary: '本轮不支持的执行失败',
    nextAction: '保留原收据与产物，按失败类别人工决定；其他执行错误本轮不统一开放自动续作。' };
}

/** 证据指纹：绑定当前目标、run、收据与部分成果；核查后任何变化都会让旧报告失效。 */
function fingerprintOf(facts: RecoveryFacts): string {
  return createHash('sha256').update(JSON.stringify({
    v: RECOVERY_ASSESSMENT_VERSION,
    // 登记意图只改变编排状态，不改变证据；指纹不能因 needs_reconciliation → rework 自身失效。
    fingerprintVersion: 3, goalId: facts.goalId, runId: facts.runId, goalRevision: facts.goalRevision,
    checkRevision: facts.checkRevision ?? 0,
    exit: facts.coderExit ? { sha256: facts.coderExit.sha256, reason: facts.coderExit.reason, process: facts.coderExit.process } : null,
    // PID 之后被其他进程复用不改变“原身份已停止”的事实，避免准入检查因系统 PID 周转失效。
    worker: facts.worker ? { identity: facts.worker.claimed, state: provedGone(facts.worker) ? 'stopped' : facts.worker.state } : null,
    supervisor: facts.supervisor ? { identity: facts.supervisor.claimed, state: provedGone(facts.supervisor) ? 'stopped' : facts.supervisor.state } : null,
    children: facts.childrenAlive.map(item => item.pid),
    childrenError: facts.childrenError ?? null,
    files: facts.partialFiles.map(item => [item.path, item.sha256, item.size]),
    timeoutMs: facts.requestTimeoutMs,
  })).digest('hex');
}

export interface RecoveryCollectorOptions {
  protocol: DeliveryProtocol;
  stateRoot: string;
  goalId: string;
  processProbe: ProcessProbe;
  descendantProbe?: DescendantProbe;
  /** 只供已领取执行租约的启动事务复核旧 run；不把本调用自己的租约误作冲突。 */
  continuationStartToken?: string;
}

/** 读取一个目标的当前证据并给出评估。它不写数据库、不启动执行、不判定业务成功。 */
export function collectRecoveryAssessment(options: RecoveryCollectorOptions): RecoveryAssessment {
  const { protocol, stateRoot, goalId, processProbe } = options;
  const goal = protocol.getGoal(goalId);
  const support = protocol.recoverySupport(goalId);
  const continuation = protocol.pendingContinuation(goalId);
  const emptySupport = support;
  if (!goal.activeRunId) {
    return assessRecovery({ goalId, status: goal.status, activeRunId: null, runId: null, runStatus: null, agent: null,
      origin: null, parentRunId: null, workspace: null, hasCoderLaunch: false, coderExit: null, coderExitError: null,
      storedEvidence: false, executionOwned: false, worker: null, supervisor: null,
      childrenAlive: [], partialFiles: [], partialFilesSkipped: 0, artifactProblem: null, support: emptySupport,
      requestTimeoutMs: 0, continuation: continuation ? { pending: continuation.state === 'intent', startedRunId: continuation.newRunId } : null,
      lastCheck: null, externalEffectSignals: [] });
  }
  const run = protocol.getActiveRun(goalId);
  const runDir = join(stateRoot, goalId, run.id);
  const coderDir = join(runDir, 'coder');
  const coderRequest = readJson(join(coderDir, 'request.json'));
  const requestTimeoutMs = Number.isFinite(Number(coderRequest?.timeoutMs)) ? Number(coderRequest?.timeoutMs) : 0;
  const hasCoderLaunch = Boolean(coderRequest);
  let coderExit: RunnerExitFact | null = null;
  let coderExitError: string | null = null;
  if (hasCoderLaunch) {
    try { coderExit = readRunnerExit({ dir: coderDir, taskId: goal.id, runId: run.id, phase: 'coder',
      ...(run.runnerStartedAt ? { startedAt: run.runnerStartedAt } : {}) }); }
    catch (error) { coderExitError = error instanceof Error ? error.message : String(error); }
  }
  // 停止证明：worker 与监督器都必须按记录的身份证实不在运行；直接子进程也必须是空的。
  const needsStopProof = !['planning','accepted','blocked','rework','delivered','cancelled','abandoned','cancelling'].includes(goal.status) || Boolean(options.continuationStartToken);
  const worker = needsStopProof ? observeRecorded(join(coderDir, 'process.json'), goal.id, run.id, processProbe) : null;
  const supervisor = needsStopProof ? observeRecorded(join(coderDir, 'supervisor.json'), goal.id, run.id, processProbe) : null;
  const childrenAlive: RecoveryFacts['childrenAlive'] = [];
  let childrenError: string | null = null;
  let childrenProbeFailed = false;
  // Windows 的 ParentProcessId 在父进程退出后仍可查；监督器也可能留下直接子进程。
  // 探针缺失或失败都必须保留未知，不能转换成“没有子进程”。
  for (const observation of [worker, supervisor]) {
    if (!observation) continue;
    try {
      if (!options.descendantProbe) throw Error('缺少子进程探针');
      childrenAlive.push(...options.descendantProbe.list(observation.claimed.pid));
    } catch (error) {
      childrenError = error instanceof Error ? error.message : String(error);
      if (options.descendantProbe) childrenProbeFailed = true;
    }
  }

  const partial = collectPartialFiles(run.workspace, coderExit);

  let artifactProblem: string | null = null;
  if (coderExit?.businessOk) {
    for (const artifact of coderExit.artifacts) {
      try {
        const stat = statSync(artifact.path);
        if (stat.size !== artifact.size || hashFile(artifact.path) !== artifact.sha256) { artifactProblem = `产物已变化：${artifact.path}`; break; }
      } catch { artifactProblem = `产物不存在：${artifact.path}`; break; }
    }
  }

  return assessRecovery({
    goalId, status: options.continuationStartToken && continuation ? 'needs_reconciliation' : goal.status,
    activeRunId: goal.activeRunId, runId: run.id, runStatus: run.status,
    agent: run.agent, origin: (run.origin ?? 'initial') as RunOrigin, parentRunId: run.parentRunId ?? null,
    workspace: run.workspace, hasCoderLaunch, coderExit, coderExitError,
    storedEvidence: run.hasEvidence, executionOwned: protocol.executionOwned(goalId) &&
      !(options.continuationStartToken && protocol.executionOwnedBy(goalId, options.continuationStartToken)),
    worker, supervisor, childrenAlive, childrenError, childrenProbeFailed,
    goalRevision: createHash('sha256').update(JSON.stringify([goal.instruction, goal.acceptance, goal.reviewPolicy, goal.pageDelivery])).digest('hex'),
    checkRevision: protocol.recoveryCheckRevision(goalId, run.id),
    partialFiles: partial.files, partialFilesSkipped: partial.skipped,
    artifactProblem,
    support,
    requestTimeoutMs,
    continuation: options.continuationStartToken ? null : continuation ? { pending: continuation.state === 'intent', startedRunId: continuation.newRunId } : null,
    lastCheck: lastCheckFor(protocol, goalId, run.id),
    externalEffectSignals: externalEffectSignals(protocol, goal),
  });
}

/** 后台评估用新鲜异步快照；它不是启动授权，启动事务仍使用同步实时复核。 */
export async function collectRecoveryAssessmentAsync(options: Omit<RecoveryCollectorOptions, 'processProbe' | 'descendantProbe'> & {
  onSnapshot?: (snapshot: {processProbe: ProcessProbe; descendantProbe: DescendantProbe}, runId: string | null) => void;
}): Promise<RecoveryAssessment> {
  const goal = options.protocol.getGoal(options.goalId);
  const pids: number[] = [];
  if (goal.activeRunId && !['planning','accepted','blocked','rework','delivered','cancelled','abandoned','cancelling'].includes(goal.status)) {
    const runDir = join(options.stateRoot, goal.id, goal.activeRunId);
    for (const stage of executionStageNames(runDir)) {
    const dir=join(runDir,stage);
    for (const name of executionIdentityNames(dir)) {
      const record = readJson(join(dir, name));
      const identity = record?.identity as ProcessIdentity | undefined;
      if (record?.taskId === goal.id && record?.runId === goal.activeRunId && Number.isInteger(identity?.pid) && identity!.pid > 0) pids.push(identity!.pid);
    }
  }
  }
  try {
    const snapshot = await systemProcessSnapshot(pids);
    options.onSnapshot?.(snapshot, goal.activeRunId);
    // 等待期间目标或身份变化时，收集器重新读当前事实；不在快照内的 PID 会保留未知。
    return collectRecoveryAssessment({...options, ...snapshot});
  } catch (error) {
    options.onSnapshot?.({processProbe:{inspect(){throw error;}},descendantProbe:{list(){throw error;}}},goal.activeRunId);
    return collectRecoveryAssessment({...options,
      processProbe: {inspect() { throw error; }}, descendantProbe: {list() { throw error; }}});
  }
}

/** 只返回最近的核查处置；指纹比较在 assessRecovery 内完成，过期的处置不会继续生效。 */
function lastCheckFor(protocol: DeliveryProtocol, goalId: string, runId: string): RecoveryFacts['lastCheck'] {
  const record = protocol.recoveryRecord(goalId, runId);
  return record ? { fingerprint: record.fingerprint, disposition: record.disposition,
    findings: record.report.findings, nextInstruction: record.report.nextInstruction } : null;
}

/** 从退出收据的 drift 列表取本轮真实改动的文件，并核对内容仍与收据一致。 */
function collectPartialFiles(workspace: string | null, exit: RunnerExitFact | null): { files: RecoveryPartialFile[]; skipped: number } {
  if (!exit || !workspace) return { files: [], skipped: 0 };
  const driftPath = join(resolve(exit.path, '..'), 'drift.json');
  const drift = readJson(driftPath) as { changed?: Array<{ path: string; after: string }>; added?: Array<{ path: string; sha256: string }> } | null;
  if (!drift) return { files: [], skipped: 0 };
  const root = resolve(workspace);
  const candidates = [...(drift.changed ?? []).map(item => ({ path: item.path, sha256: item.after })), ...(drift.added ?? [])]
    .filter(item => typeof item?.path === 'string' && typeof item?.sha256 === 'string')
    .map(item => ({ path: resolve(item.path), sha256: item.sha256 }))
    .filter(item => { const rel = relative(root, item.path); return !rel.startsWith('..') && !isAbsolute(rel); })
    .sort((a, b) => a.path.localeCompare(b.path));
  const files: RecoveryPartialFile[] = [];
  let skipped = Math.max(0, candidates.length - MAX_INHERIT_FILES);
  let totalBytes = 0;
  for (const item of candidates.slice(0, MAX_INHERIT_FILES)) {
    try {
      const stat = statSync(item.path);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INHERIT_BYTES || totalBytes + stat.size > MAX_TOTAL_BYTES) { skipped += 1; continue; }
      totalBytes += stat.size;
      const sha256 = hashFile(item.path);
      // 收据中的哈希与当前内容不一致时，该文件不能作为可继承成果。
      if (sha256 !== item.sha256) { skipped += 1; continue; }
      files.push({ path: item.path, sha256, size: stat.size, modifiedAt: stat.mtime.toISOString() });
    } catch { skipped += 1; }
  }
  return { files, skipped };
}

function externalEffectSignals(protocol: DeliveryProtocol, goal: { id: string; activeRunId: string | null; pageDelivery?: unknown }): string[] {
  const signals: string[] = [];
  if (goal.pageDelivery) signals.push('目标配置了页面发布，可能已有对外发布动作');
  try {
    const events = protocol.recentEvents(200).filter(event => event.goalId === goal.id && event.runId === goal.activeRunId);
    for (const event of events) {
      if (['delivered', 'page_published', 'publication_requested'].includes(event.type)) signals.push(`执行历史已记录 ${event.type}`);
    }
  } catch { /* 读事件失败不改变结论：仍按未确认处理 */ }
  return signals;
}

function observeRecorded(path: string, goalId: string, runId: string, probe: ProcessProbe): ProcessObservation | null {
  if (!existsSync(path)) return null;
  try {
    const recorded = JSON.parse(readFileSync(path, 'utf8')) as { taskId?: string; runId?: string; identity?: ProcessIdentity };
    if (recorded.taskId !== goalId || recorded.runId !== runId || !recorded.identity) return null;
    return observeProcessIdentity(recorded.identity, probe);
  } catch { return null; }
}

function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try { const value = JSON.parse(readFileSync(path, 'utf8')); return value && typeof value === 'object' ? value as Record<string, unknown> : null; }
  catch { return null; }
}

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
