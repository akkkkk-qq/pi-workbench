import {collectExecutionStopProof} from './execution-stop.ts';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, isAbsolute, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { TaskWorkspaces } from './task-workspace.ts';
import { canonicalPath } from './fs-paths.mjs';
import { DeliveryProtocol, ExecutionCapacityWait, type DeliveryGoal } from './delivery-protocol.ts';
import { WORKER_HANDOFF_RULES } from './worker-handoff.ts';
import { deliveryTarget } from './delivery-contract.mjs';
import type { HerdrClient } from './herdr.ts';
import { EvidenceRunner, type RunExecutor, type RunnerRequest } from './evidence-runner.ts';
import { canCloseUnproven, classifyGoal, type Convergence, type ConvergenceInput } from './convergence.ts';
import { observeProcessIdentity, provedGone, systemDescendantProbe, systemProcessProbe, systemProcessSnapshot, type DescendantProbe, type ProcessIdentity, type ProcessObservation, type ProcessProbe } from './process-identity.ts';
import { collectRecoveryAssessment, collectRecoveryAssessmentAsync, type RecoveryAssessment } from './recovery-assessment.ts';

export class GoalOrchestrator {
  get workspaces(): TaskWorkspaces { return new TaskWorkspaces(this.stateRoot); }
  /** 旧 run 保留原目录；新目标及其返工使用已登记的隔离目录。 */
  private prepareWorkspace(goal: DeliveryGoal, project: string): string {
    if (goal.activeRunId && !this.workspaces.get(goal.id)) return this.protocol.getActiveRun(goal.id).workspace ?? project;
    return this.workspaces.prepare(goal.id, project);
  }
  /** 新目标初次启动的外部门禁；已有 run 的验收、对账和有限返工仍由交付协议决定。 */
  initialStartGuard?: (goalId:string)=>void;
  constructor(readonly protocol: DeliveryProtocol, readonly herdr: HerdrClient,
    readonly cwd: string, readonly stateRoot: string, readonly runner: RunExecutor = new EvidenceRunner(),
    readonly processProbe: ProcessProbe = systemProcessProbe(),
    readonly descendantProbe: DescendantProbe = systemDescendantProbe()) {}

  /**
   * 计算本次派发「调用方声明的命令」指纹。
   *
   * 注意与 `run-supervisor.mjs` 记录的 `commandHash` 区分：后者是监督器**实际** spawn 的命令，
   * 中间可能经过包装或改写；这里记的是**派发时声明**的那一条，用来证明「启动的就是当初声明的那次」。
   */
  private launchCommandHash(goalId: string, workspace: string, timeoutMs: number): string {
    return createHash('sha256')
      .update(JSON.stringify({ goalId, phase: 'coder', workspace, timeoutMs }))
      .digest('hex');
  }

  /** 消费意图前在同一事务核查旧证据；核查失败撤回意图，不能先启动 worker 再补救。 */
  private startCoder(goalId: string, workspace: string, timeoutMs: number, token: string): DeliveryGoal {
    const continuation = this.protocol.pendingContinuation(goalId);
    try {
      return this.protocol.startRun(goalId, 'pi-runner', workspace, [], undefined, {
        budgetMs: timeoutMs,
        // 认领记账：与 run 创建同事务落库，早于 runner.launch/run 启动进程。
        claim: { launchCommandHash: this.launchCommandHash(goalId, workspace, timeoutMs) },
        revalidateContinuation: () => {
          const fresh = collectRecoveryAssessment({ protocol: this.protocol, stateRoot: this.stateRoot, goalId,
            processProbe: this.processProbe, descendantProbe: this.descendantProbe, continuationStartToken: token });
          return { fingerprint: fresh.fingerprint, executable: fresh.action === 'handoff-check' && fresh.executable, blockers: fresh.blockers };
        },
      });
    } catch (error) {
      if (continuation && !(error instanceof ExecutionCapacityWait)) {
        this.protocol.invalidateContinuation(goalId, continuation.intentId, String(error));
      }
      throw error;
    }
  }

  /** 只提交当前阶段，收据由后台对账读取；租约释放不代表 worker 已退出。 */
  async launchStage(goalId: string, timeoutMs: number, workspace: string, supplement = ''): Promise<DeliveryGoal> {
    if (this.protocol.isHerdrGoal(goalId)) throw Error('该目标已登记常驻 Herdr 执行，不能另起有限 Coder');
    if (!this.runner.launch) throw Error('当前 runner 不支持后台提交');
    const schedule = this.protocol.scheduleForGoal(goalId);
    if (schedule && schedule.state !== 'dispatched') throw Error('定时安排尚未触发，不能执行');
    const token = randomUUID();
    if (!this.protocol.acquireExecution(goalId, token)) throw Error('目标执行已被领取');
    let ownedRunId: string | null = null;
    try {
      let goal = this.protocol.getGoal(goalId);
      if(goal.status==='planning'&&!goal.activeRunId)this.initialStartGuard?.(goalId);
      // executed 已交回主 Agent 验收；后台重复推进不能另起验收进程。
      if (goal.status === 'executed') return goal;
      if (!['planning', 'rework'].includes(goal.status)) throw Error(`目标状态 ${goal.status}，不能重复提交`);
      if (this.runner instanceof EvidenceRunner && !this.protocol.workerLaunch(goalId)) this.runner.assertReady();
      if (!isAbsolute(workspace)) throw Error('必须指定项目绝对路径 workspace');
      const requested = resolve(workspace);
      if(this.workspaces.get(goal.id)&&!existsSync(requested))throw Error('已登记的工作目录缺失，保留原记录，不自动重建');
      if (requested === parse(requested).root || requested.toLowerCase() === homedir().toLowerCase()) throw Error('workspace 必须是具体项目目录');
      mkdirSync(requested, { recursive: true });
      const project = canonicalPath(requested);
      if (project === parse(project).root || project.toLowerCase() === canonicalPath(homedir()).toLowerCase()) throw Error('workspace 指向用户目录或磁盘根目录');
      goal = this.startCoder(goalId, this.prepareWorkspace(goal, project), timeoutMs, token);
      ownedRunId = goal.activeRunId;
      const request = this.request(goal, timeoutMs);
      await this.runner.launch({ ...request, prompt: `${request.prompt}\n${supplement}` });
      return this.protocol.getGoal(goalId);
    } catch (error) {
      if(error instanceof ExecutionCapacityWait) {
        this.protocol.queueExecution(goalId,workspace,timeoutMs,'background');
        return this.protocol.getGoal(goalId);
      }
      const current = this.protocol.getGoal(goalId);
      if (ownedRunId && current.activeRunId === ownedRunId && ['running', 'verifying'].includes(current.status)) {
        this.protocol.recordRunIssue(goalId, ownedRunId, String(error));
      }
      throw error;
    } finally { this.protocol.releaseExecution(goalId, token); }
  }

  /** Return after real supervisor admission, retaining the execution lease until receipt. */
  async dispatch(goalId: string, timeoutMs = 900_000, workspace = this.cwd): Promise<DeliveryGoal> {
    if (this.protocol.getGoal(goalId).status === 'executed') return this.protocol.getGoal(goalId);
    return new Promise<DeliveryGoal>((resolve, reject) => {
      const work = this.execute(goalId, timeoutMs, workspace, () => resolve(this.protocol.getGoal(goalId)));
      void work.then(resolve, reject);
    });
  }

  async execute(goalId: string, timeoutMs = 900_000, workspace = this.cwd, onStarted?: () => void): Promise<DeliveryGoal> {
    if (this.protocol.isHerdrGoal(goalId)) throw Error('该目标已登记常驻 Herdr 执行，不能另起有限 Coder');
    const schedule = this.protocol.scheduleForGoal(goalId);
    if (schedule && schedule.state !== 'dispatched') throw Error('定时安排尚未触发、已取消或需要核查，不能直接执行');
    const token = randomUUID();
    if (!this.protocol.acquireExecution(goalId, token)) throw Error('不能开始：目标执行已被领取');
    const heartbeat = setInterval(() => { try { this.protocol.renewExecution(goalId, token); } catch {} }, 10000);
    heartbeat.unref();
    let ownedRunId: string | null = null;
    try {
      let goal = this.protocol.getGoal(goalId);
      if(goal.status==='planning'&&!goal.activeRunId)this.initialStartGuard?.(goalId);
      if (!['planning', 'rework', 'executed'].includes(goal.status)) throw Error(`目标当前状态为 ${goal.status}，不能开始自动执行`);
      // executed 只等待主 Agent 验收；后台不再启动第二个验收进程。
      if (goal.status === 'executed') return goal;
      while (['planning', 'rework'].includes(goal.status)) {
        if (this.runner instanceof EvidenceRunner && !this.protocol.workerLaunch(goalId)) this.runner.assertReady();
        if (!isAbsolute(workspace)) throw Error('必须指定项目绝对路径 workspace');
        const requested = resolve(workspace);
        if(this.workspaces.get(goal.id)&&!existsSync(requested))throw Error('已登记的工作目录缺失，保留原记录，不自动重建');
        if (requested === parse(requested).root || requested.toLowerCase() === homedir().toLowerCase()) throw Error('workspace 必须是具体项目目录，不能是用户目录或磁盘根目录');
        mkdirSync(requested, { recursive: true });
        const project = canonicalPath(requested);
        if (project === parse(project).root || project.toLowerCase() === canonicalPath(homedir()).toLowerCase()) throw Error('workspace 指向用户目录或磁盘根目录');
        goal = this.startCoder(goalId, this.prepareWorkspace(goal, project), timeoutMs, token);
        ownedRunId = goal.activeRunId;
        await this.runner.run({ ...this.request(goal, timeoutMs), onStarted });
        goal = this.submitCoder(goal);
        return goal;
      }
      return goal;
    } catch (error) {
      if(error instanceof ExecutionCapacityWait) {
        this.protocol.queueExecution(goalId,workspace,timeoutMs,'finite');
        return this.protocol.getGoal(goalId);
      }
      const goal = this.protocol.getGoal(goalId);
      if (ownedRunId && goal.activeRunId === ownedRunId) this.protocol.recordRunIssue(goalId, ownedRunId, String(error));
      throw error;
    } finally {
      clearInterval(heartbeat);
      this.protocol.releaseExecution(goalId, token);
    }
  }

  /** Durable + on-disk facts one convergence decision needs. Single source of truth for "what now?". */
  convergence(goalId: string, probe: ProcessProbe = this.processProbe): { goal: DeliveryGoal; input: ConvergenceInput; verdict: Convergence } {
    const goal = this.protocol.getGoal(goalId);
    const run = goal.activeRunId ? this.protocol.getActiveRun(goalId) : undefined;
    const base = goal.activeRunId ? join(this.stateRoot, goalId, goal.activeRunId) : undefined;
    const hasRunnerReceipt = Boolean(base && existsSync(join(base, 'coder', 'result.json')));
    const hasLaunchEvidence = Boolean(base && existsSync(join(base, 'coder', 'request.json')));
    const executionOwned = this.protocol.executionOwned(goalId);
    // 数据库事务内的认领记录：只要存在，就不能再声称「从未启动」。
    const hasLaunchClaim = Boolean(run?.runnerStartedAt);
    const missingReceiptPhases: Array<'coder'> = [];
    if (hasLaunchEvidence && !hasRunnerReceipt) missingReceiptPhases.push('coder');

    // A lease says only that a coordinator still owns work; its expiry does not prove that an
    // OS process exited. Cancellation guidance therefore observes the launched Coder, which
    // still owes a receipt, and keeps an unreadable/missing identity explicitly unknown.
    let cancellationProcessState: ConvergenceInput['cancellationProcessState'] = 'not_applicable';
    if (goal.status === 'cancelling' && missingReceiptPhases.length) {
      const observation = this.#observePhase(goal, probe);
      cancellationProcessState = observation.state === 'same_process_alive' ? 'alive'
        : !provedGone(observation) ? 'unknown' : 'stopped';
    } else if (goal.status === 'cancelling' && hasLaunchEvidence) {
      cancellationProcessState = 'stopped';
    }
    const input: ConvergenceInput = {
      status: goal.status,
      ...(run === undefined ? {} : { runStatus: run.status, runAgent: run.agent }),
      hasRunnerReceipt,
      hasStoredRunEvidence: Boolean(run?.hasEvidence),
      hasLaunchEvidence,
      hasLaunchClaim,
      executionOwned,
      ...(this.protocol.isBackgroundGoal(goalId) && ['running', 'verifying'].includes(goal.status) ? {
        backgroundWorkerAlive: this.#observePhase(goal, probe).state === 'same_process_alive',
      } : {}),
      cancellationProcessState,
      missingReceiptPhases,
      terminationEligible: goal.status === 'cancelling' && !executionOwned &&
        !hasRunnerReceipt && !run?.hasEvidence && missingReceiptPhases.length > 0 &&
        cancellationProcessState === 'stopped',
      reworkCount: goal.reworkCount,
      maxReworks: goal.maxReworks,
    };
    return { goal, input, verdict: classifyGoal(input) };
  }

  /** 取消与后台 worker 存活分类同样不得在监控线程同步执行系统命令。 */
  async convergenceAsync(goalId: string): Promise<ReturnType<GoalOrchestrator['convergence']>> {
    const goal = this.protocol.getGoal(goalId);
    if (!goal.activeRunId || !(goal.status === 'cancelling' || (this.protocol.isBackgroundGoal(goalId) && ['running','verifying'].includes(goal.status)))) return this.convergence(goalId);
    const pids: number[] = [];
    try { const record = JSON.parse(readFileSync(join(this.stateRoot,goalId,goal.activeRunId,'coder','process.json'),'utf8'));
      if(record.taskId===goalId && record.runId===goal.activeRunId && Number.isInteger(record.identity?.pid) && record.identity.pid>0) pids.push(record.identity.pid);
    } catch { /* 缺失或损坏的身份由分类器保留未知。 */ }
    try { return this.convergence(goalId,(await systemProcessSnapshot(pids)).processProbe); }
    catch(error) { return this.convergence(goalId,{inspect(){throw error;}}); }
  }

  /**
   * 只读恢复评估：监控、状态页、`/recovergoal` 与核查工具共用的唯一判断入口。
   * 它不写库、不启动执行；提交处置与启动前由协议事务重新校验证据指纹。
   */
  recovery(goalId: string): RecoveryAssessment {
    return collectRecoveryAssessment({ protocol: this.protocol, stateRoot: this.stateRoot, goalId,
      processProbe: this.processProbe, descendantProbe: this.descendantProbe });
  }

  /** 后台轮询不得在输入事件循环同步启动 PowerShell；不改变启动事务的实时门禁。 */
  private readonly relaySnapshots = new Map<string, {runId: string | null; processProbe: ProcessProbe; descendantProbe: DescendantProbe}>();
  recoveryAsync(goalId: string): Promise<RecoveryAssessment> {
    return collectRecoveryAssessmentAsync({protocol: this.protocol, stateRoot: this.stateRoot, goalId,
      onSnapshot:(snapshot,runId)=>{
        this.relaySnapshots.set(goalId,{runId,...snapshot});
        const goal=this.protocol.getGoal(goalId);
        if(goal.status!=='needs_reconciliation'||!runId||goal.activeRunId!==runId||this.protocol.isHerdrGoal(goalId))return;
        const proof=collectExecutionStopProof({goalId,runId,runDir:join(this.stateRoot,goalId,runId),...snapshot});
        if(proof)this.protocol.recordStoppedExecution(proof);
      }});
  }

  /** 仅供已异步核查的只读事件准入；每次重读当前收据/文件，绝不授权启动 worker。 */
  recoveryForRelay(goalId: string): RecoveryAssessment {
    const snapshot=this.relaySnapshots.get(goalId);
    if(!snapshot || snapshot.runId!==this.protocol.getGoal(goalId).activeRunId) throw Error('恢复事件尚无当前 run 的异步核查快照');
    return collectRecoveryAssessment({protocol:this.protocol,stateRoot:this.stateRoot,goalId,...snapshot});
  }

  #observePhase(goal: DeliveryGoal, probe: ProcessProbe = this.processProbe): ProcessObservation {
    const processPath = join(this.request(goal, 0).dir, 'process.json');
    if (!existsSync(processPath)) {
      return { claimed: { pid: 0, creationTime: null }, state: 'unverifiable', detail: 'coder 缺少进程身份记录' };
    }
    try {
      const recorded = JSON.parse(readFileSync(processPath, 'utf8')) as { taskId?: string; runId?: string; identity?: ProcessIdentity };
      if (recorded.taskId !== goal.id || recorded.runId !== goal.activeRunId || !recorded.identity) {
        return { claimed: recorded.identity ?? { pid: 0, creationTime: null }, state: 'unverifiable', detail: 'coder 进程身份记录不属于当前运行或缺少 identity' };
      }
      return observeProcessIdentity(recorded.identity, probe);
    } catch {
      return { claimed: { pid: 0, creationTime: null }, state: 'unverifiable', detail: 'coder 进程身份记录无法读取' };
    }
  }

  /** Closes a run that can never be proven to have executed; refuses when any evidence exists. */
  closeUnproven(goalId: string, findings: string): DeliveryGoal {
    const { goal, input } = this.convergence(goalId);
    if (!goal.activeRunId) throw Error('目标没有活跃运行，无需关闭');
    const closable = canCloseUnproven(input);
    if (!closable.ok) throw Error(`不能按“未执行”关闭：${closable.reason}`);
    return this.protocol.closeUnprovenRun(goalId, goal.activeRunId, findings);
  }

  /**
   * Ends an interrupted run on human instruction, after proving from the recorded launch
   * identity that the worker is gone. It refuses when a receipt exists, when a process is
   * still alive, or when the identity cannot be checked; it writes an audit record and
   * deliberately never writes `result.json`, so no exit receipt is manufactured.
   */
  terminateUnproven(goalId: string, findings: string, probe: ProcessProbe = systemProcessProbe()): DeliveryGoal {
    if (!findings.trim()) throw Error('人工结束运行必须记录检查结论');
    const goal = this.protocol.getGoal(goalId);
    if (!goal.activeRunId) throw Error('目标没有活跃运行，无需结束');
    if (!['running', 'verifying', 'cancelling', 'needs_reconciliation'].includes(goal.status)) throw Error(`目标状态为 ${goal.status}，不能按“退出未证实”结束`);
    const observations: ProcessObservation[] = [];
    const dir = this.request(goal, 0).dir;
    if (existsSync(join(dir, 'request.json'))) {
      if (existsSync(join(dir, 'result.json'))) throw Error(`已有退出收据 ${join(dir, 'result.json')}，必须走正常验收/恢复路径，不能按“退出未证实”结束`);
      const processPath = join(dir, 'process.json');
      if (!existsSync(processPath)) throw Error(`缺少进程身份记录 ${processPath}，无法核实退出`);
      const recorded = JSON.parse(readFileSync(processPath, 'utf8')) as { taskId?: string; runId?: string; identity?: ProcessIdentity };
      if (recorded.taskId !== goalId || recorded.runId !== goal.activeRunId) throw Error(`进程身份记录不属于本次运行：${processPath}`);
      if (!recorded.identity) throw Error(`进程身份记录缺少 identity：${processPath}`);
      observations.push(observeProcessIdentity(recorded.identity, probe));
    }
    if (!observations.length) throw Error('这次运行没有任何启动记录；请用 closegoal 按“未执行”关闭');
    const alive = observations.filter(item => item.state === 'same_process_alive');
    if (alive.length) throw Error(`进程仍在运行，请先停止它：${alive.map(item => item.detail).join('；')}`);
    const unknown = observations.filter(item => !provedGone(item));
    if (unknown.length) throw Error(`无法核实进程身份，不做结束：${unknown.map(item => item.detail).join('；')}`);
    const runDir = join(this.stateRoot, goalId, goal.activeRunId);
    mkdirSync(runDir, { recursive: true });
    try {
      writeFileSync(join(runDir, 'termination.json'), `${JSON.stringify({ version: 1, taskId: goalId, runId: goal.activeRunId,
        at: new Date().toISOString(), decidedBy: 'operator', findings: findings.trim(), identity: observations, exitReceipt: 'absent' }, null, 2)}\n`, { flag: 'wx' });
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('这次运行已有终止记录，不能重复结束');
      throw error;
    }
    return this.protocol.terminateUnprovenRun(goalId, goal.activeRunId, { findings, identity: observations });
  }

  /** 只构造 Coder 请求；验收由主 Agent 直接完成，不再另起 reviewer 进程。 */
  private request(goal: DeliveryGoal, timeoutMs: number): RunnerRequest {
    const run = this.protocol.getActiveRun(goal.id);
    // 启动前已核对继承快照；模式进入 request.json，提交时原样复用与允许修订分别核查。
    const continuation = run.origin === 'infrastructure' ? this.protocol.continuationForRun(goal.id, run.id) : null;
    // 意图预算同时用于真实监督器截止时间和数据库累计；外部 dispatch 参数不能扩大它。
    if (continuation) timeoutMs = continuation.timeoutMs;
    const inherited = continuation?.report.inheritance.map(item => ({ path: item.path, sha256: item.sha256, ...(item.mode ? { mode: item.mode } : {}) }));
    const runDir = join(this.stateRoot, goal.id, run.id);
    const requirements = goal.acceptance.map((a, i) => `${a.id ?? i + 1}. ${a.text}（${a.required === false ? '可选' : '必选'}；${a.method ?? '实际检查'}）`).join('\n');
    const prior = goal.verification as { passed?: boolean; evidence?: string } | null;
    const rework = prior?.passed === false ? `\n上一轮未通过，请修复这些具体问题，并重新检查全部标准：\n${prior.evidence}\n` : '';
    const phaseDir = join(runDir, 'coder');
    const businessPath = join(phaseDir, 'coder-result.json');
    const checker = fileURLToPath(new URL('./check-result.mjs', import.meta.url));
    const workspace = run.workspace ?? this.cwd;
    // One structured delivery constraint, shared with the worker self-check, the supervisor and
    // the delivery end (`delivery-contract.mjs`): when the goal declares a Telegram file, the run
    // must produce exactly that file name or it can never be accepted or delivered.
    const delivery = deliveryTarget({ deliveryFileName: goal.deliveryFileName, workspace, runId: run.id,mobileHtml:Boolean(goal.pageDelivery) });
    // Verification must never rewrite an older report: every run writes inside its own directory.
    const reportPath = delivery?.absolutePath ?? join(workspace, 'acceptance-reports', run.id, 'acceptance-report.md');
    const reportRule = delivery
      ? `- 交付文件（本目标已指定 Telegram 附件）：artifacts 中必须恰好有一条文件名为 ${delivery.fileName} 的非空本轮产物，可同时列出其他不同名的业务产物；缺失或同名重复会被自检、监督器与验收端拒绝。任务或验收标准明确指定业务文件路径时，必须在该路径完成产物，并直接将其登记为唯一同名交付项，不必额外生成同名副本；不得用报告目录替代任务要求的路径。未指定业务路径时，推荐本次运行的独立路径 ${delivery.absolutePath}；不得覆盖或改写任何既有验收报告`
      : `- 报告文件：如需写报告，必须写到本次运行的独立路径 ${reportPath}；不得覆盖或改写任何既有报告`;
    const prompt = `你是单次任务执行 Agent。完成任务：${goal.instruction}\n验收要求：\n${requirements}\n\n结果提交契约（结果文件由你自己写，不合规会被拒绝）：\n- 结果文件：${businessPath}\n- 必填字段：taskId=${JSON.stringify(goal.id)}、runId=${JSON.stringify(run.id)}、reason="goal_complete"、summary（必须是单个字符串，可用 \\n 换行，但不要写数组或对象）、artifacts（非空数组，每项是相对工作目录的路径，必须是本轮真实新建或内容确实变化的非空文件（下方续作清单明确允许的继承文件除外）；不要列入未声明继承且本轮未修改的旧文件，也不要把结果文件或运行证据列为产物）、checks（可选数组，每项 {name, passed, details}）\n- 成功结果不要写 error 字段；确实无法完成时如实声明，不要伪造成功：把 {"taskId":…, "runId":…, "reason":"error", "error":"具体原因"} 写入结果文件（reason 也可用 read_error/http_error/time_budget/page_budget/budget_exhausted）。这类结果会被记为失败收据交人工处理，不会被判定达成\n- 退出前必须自检，不通过就改到通过为止：node ${checker} ${phaseDir}\n${reportRule}\n- 可选进度标记（用于定位超时发生在哪一步）：每完成一步，把 {"stage":"...","note":"..."} 写入环境变量 TASK_PROGRESS_PATH 指向的文件\n完成后退出。`;
    return { launch:this.protocol.workerLaunch(goal.id), taskId: goal.id, goalTitle: goal.title, runId: run.id, phase: 'coder', cwd: workspace,
      // 认领时间进入 request.json，监督器原样写回收据；读取时与本 run 的登记值比对。
      ...(run.runnerStartedAt ? {startedAt: run.runnerStartedAt} : {}),
      dir: phaseDir, prompt: prompt + (continuation ? `\n[基础设施续作] 上一 run 因执行超时中断。已核查的起始成果（未改动时也可登记为 artifacts，不要为制造变化而改写）：\n${continuation.report.inheritance.map(item => `- ${item.path}：${item.mode === 'revise' ? '允许修订；新内容必须重新自检并提交当前 run 的产物证据' : '原样保留，不得修改；发现问题应报告缺口，不能违反该约束'}`).join('\n') || '- 无可直接复用文件'}\n缺项：${continuation.report.missing.map(text => `\n- ${text}`).join('') || '见续作指令'}\n续作指令：${continuation.report.nextInstruction}\n只修改缺项与明确允许修订的文件；原样保留要求优先于续作指令中的修改建议，冲突时报告缺口。全部原验收标准仍然有效，不能沿用旧结论代替新内容验收。` : '')
      + (delivery?.fileName.toLowerCase().endsWith('.html')?`\n最终报告采用完整手机 HTML，验收前完成转换并将最终 HTML 纳入 artifacts。可用本地转换器：node "${fileURLToPath(new URL('./mobile-report.mjs',import.meta.url)).replace(/\\/g,'/')}" <源Markdown> <最终HTML> <标题>。宽表局部滚动，375px 无整页横向溢出。验收后不再转换或改写。`:'') + (this.workspaces.get(goal.id) ? `\n隔离工作区：${JSON.stringify(this.workspaces.get(goal.id))}。只修改当前隔离目录；结果说明分支与基线，不能声称已合并原项目。` : '') + rework + '\n' + WORKER_HANDOFF_RULES, timeoutMs, ...(delivery ? { delivery } : {}), ...(inherited?.length ? { inherited } : {}) };
  }
  private submitCoder(goal: DeliveryGoal): DeliveryGoal {
    const receipt = this.runner.read(this.request(goal, 0));
    return this.protocol.submitRun(goal.id, goal.activeRunId!, { ...receipt.business,
      runnerReceipt: join(this.request(goal, 0).dir, 'result.json'), artifacts: receipt.artifacts.map(a => a.path) });
  }
  async recover(goalId: string): Promise<DeliveryGoal> {
    const goal = this.protocol.getGoal(goalId);
    // 仅因 Coder 自检未通过的阻塞：核对退出身份后交主 Agent 验收，不重跑 Coder。
    if(goal.status==='blocked'&&goal.activeRunId) {
      const request=this.request(goal,0),receipt=this.runner.read(request);
      if(!receipt.identity?.creationTime)throw Error('缺少 Coder 出生身份，不能恢复旧自检阻塞');
      return this.protocol.reconcileCoderChecks(goalId,goal.activeRunId,observeProcessIdentity(receipt.identity,systemProcessProbe()));
    }
    if(goal.status==='needs_reconciliation'&&goal.activeRunId&&this.protocol.getActiveRun(goalId).status==='executed'){
      const stored=this.protocol.getActiveRunEvidence(goalId);
      if(!stored.runnerReceipt)throw Error('缺少原 Coder 收据');
      const receipt=JSON.parse(readFileSync(stored.runnerReceipt,'utf8'));
      if(!receipt.identity?.creationTime)throw Error('缺少原 Coder 出生身份');
      return this.protocol.recoverInvalidatedReview(goalId,'显式核对主验收领取前的产物变更；保留旧收据，后续须新run重新执行并验收',goal.activeRunId,observeProcessIdentity(receipt.identity,systemProcessProbe()));
    }
    if (['executed','verifying'].includes(goal.status)) return this.protocol.recoverMainReview(goalId);
    if (goal.status === 'needs_reconciliation' && this.protocol.getActiveRun(goalId).status === 'verifying') {
      throw Error('主验收证据或产物需要核对；不创建独立验收进程，也不重跑 Coder');
    }
    if (goal.status === 'accepted') return goal;
    if (this.protocol.isHerdrGoal(goalId)) throw Error('已登记 Herdr 目标须核对当前结果信封与 pane，不使用有限进程恢复');
    if (goal.status === 'cancelling') {
      this.cancel(goalId); // Recreate durable markers after a crash between SQLite and filesystem writes.
      const dir = this.request(goal, 0).dir;
      if (existsSync(join(dir, 'request.json'))) {
        if (!existsSync(join(dir, 'result.json'))) throw Error('停止中，尚未确认进程退出');
        const receipt = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
        if (receipt.taskId !== goalId || receipt.runId !== goal.activeRunId || receipt.phase !== 'coder') throw Error('Cancellation receipt mismatch');
        const neverLaunched = receipt.reason === 'preflight_error' && receipt.process === 'not_launched' &&
          receipt.launchAttempted === false && receipt.identity === null && receipt.exitCode === null && receipt.signal === null;
        const hasExit = Number.isInteger(receipt.exitCode) || (typeof receipt.signal === 'string' && receipt.signal.length > 0);
        if (!neverLaunched && !hasExit) throw Error('停止中，缺少退出证据');
      }
      return this.protocol.confirmCancellation(goalId, goal.activeRunId!);
    }
    if (!['running', 'verifying', 'needs_reconciliation'].includes(goal.status)) throw Error(`目标状态为 ${goal.status}，没有可恢复的执行`);
    const phase = goal.status === 'needs_reconciliation' ? this.protocol.getActiveRun(goalId).status : goal.status;
    if (phase === 'running') {
      const dir = this.request(goal, 0).dir;
      const path = join(dir, 'result.json');
      if (existsSync(path)) {
        const receipt = JSON.parse(readFileSync(path, 'utf8'));
        if (receipt.taskId === goalId && receipt.runId === goal.activeRunId && receipt.phase === 'coder' &&
          receipt.reason === 'preflight_error' && receipt.launchAttempted === false && receipt.identity === null && receipt.exitCode === null) {
          return this.protocol.recoverInterruptedRun(goalId, `已确认启动前失败；保留原收据 ${path}：${receipt.error}`, goal.activeRunId!);
        }
      }
      return this.submitCoder(goal);
    }
    // 验收由主 Agent 在自身会话内完成；没有可单独启动或恢复的验收进程。
    throw Error('验收阶段已统一由主 Agent 完成，没有可恢复的独立验收进程');
  }
  cancel(goalId: string): DeliveryGoal {
    if (this.protocol.isHerdrGoal(goalId)) throw Error('已登记 Herdr 目标须通过所属 Agent 的控制回执取消');
    const goal = this.protocol.requestCancellation(goalId);
    if (!goal.activeRunId) return goal;
    const dir = this.request(goal, 0).dir;
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'cancel.json');
    if (!existsSync(path)) writeFileSync(path, JSON.stringify({ taskId: goal.id, runId: goal.activeRunId, at: new Date().toISOString() }), { flag: 'wx' });
    return goal;
  }
}
