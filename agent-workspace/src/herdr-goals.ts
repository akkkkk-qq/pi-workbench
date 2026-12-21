import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DeliveryProtocol, ExecutionCapacityWait, type DeliveryGoal, type AcceptanceCriterion } from './delivery-protocol.ts';
import { deliveryTarget } from './delivery-contract.mjs';
import { delegateAsync } from './coordinator.ts';
import { DelegationLedger, hashText, paneKey, readResult, resultHash, type DelegationRecord } from './delegation.ts';
import { EvidenceRunner, readRunnerExit, type RunnerExitFact, type RunnerRequest, type RunExecutor } from './evidence-runner.ts';
import type { HerdrAgent, HerdrClient } from './herdr.ts';
import type { HerdrExecutionEvidence } from './herdr-execution-evidence.ts';
import { observeProcessIdentity, provedGone, systemDescendantProbe, systemProcessProbe, type DescendantProbe, type ProcessIdentity, type ProcessObservation, type ProcessProbe } from './process-identity.ts';
import { collectRecoveryAssessment } from './recovery-assessment.ts';
import { canonicalPath, samePath } from './fs-paths.mjs';
import { artifact, baseline, diffBaseline, hash, immutable } from './run-files.mjs';
import { TaskWorkspaces } from './task-workspace.ts';
import type { PageDelivery } from './page-publication.ts';
import { derivedAgentName, type TaskFile } from './task-file.ts';

/** 暂不加载全局扩展以隔离主实例服务；保留 MCP 供任务使用，不把工具能力一并关闭。 */
const WORKER_PI_ARGS = ['--no-extensions'] as const;

/** Worker 环境：角色固定 worker、沿用同一模型配置目录；不复制凭据。 */
function workerEnvironment(): Record<string, string> {
  const env: Record<string, string> = {PI_AGENT_WORKSPACE_ROLE: 'worker'};
  if (process.env.PI_CODING_AGENT_DIR) env.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
  return env;
}

/** 一次直接派发的结果：queued 只表示已持久排队，submitState 只表示 CLI 是否接收。 */
export interface DirectDispatchResult {
  goal: DeliveryGoal; queued: boolean; runId: string | null;
  agentName: string | null; paneId: string | null;
  submitState: 'confirmed' | 'unknown' | 'rejected' | 'queued';
}

interface Binding {
  goal_id: string; target: string; pane_id: string; workspace: string;
  delegation_id: string | null; parent_goal_id: string | null;
  cancel_intent: number; cancel_ack: number; cancel_seq: number | null; error: string | null;
  session_json: string | null;
  user_handoff_run_id: string | null;
}
export interface HerdrGoalInput {
  target: string; prompt: string; acceptance?: string; resultPath?: string;
  goalId?: string; workspace?: string;
  existingGoalId?: string;
  criteria?: AcceptanceCriterion[]; maxReworks?: number; deliveryFileName?: string;
  /** 报告默认按页面链接交付时随目标固定；缺省仍走 HTML 附件。 */
  pageDelivery?: PageDelivery;
}

/** New background delegations share the goal registry, review leases and delivery protocol. */
export class HerdrGoals {
  readonly db: DatabaseSync;
  initialStartGuard?: (goalId:string)=>void;
  constructor(path: string, readonly protocol: DeliveryProtocol, readonly ledger: DelegationLedger,
    readonly herdr: HerdrClient, readonly stateRoot: string, readonly runner: RunExecutor = new EvidenceRunner(),
    // 宿主失联核查只在缺少收据时读取进程身份；测试可注入固定探针。
    readonly processProbe: ProcessProbe = systemProcessProbe(),
    // 续作启动前的复核与监控共用同一只读评估，同样需要子进程探针。
    readonly descendantProbe: DescendantProbe = systemDescendantProbe()) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS herdr_goal_bindings (
      goal_id TEXT PRIMARY KEY,target TEXT NOT NULL,pane_id TEXT NOT NULL,workspace TEXT NOT NULL,
      delegation_id TEXT,parent_goal_id TEXT,cancel_intent INTEGER NOT NULL DEFAULT 0,
      cancel_ack INTEGER NOT NULL DEFAULT 0,cancel_seq INTEGER,error TEXT,session_json TEXT,baseline_hash TEXT);`);
    // 启动意图先于外部调用；未知响应不能被当成从未创建而再次 split。
    this.db.exec(`CREATE TABLE IF NOT EXISTS herdr_worker_starts (
      goal_id TEXT PRIMARY KEY,name TEXT NOT NULL,workspace TEXT NOT NULL,
      pane_id TEXT,session_json TEXT,state TEXT NOT NULL DEFAULT 'intent');`);
    const hasBaseline=()=>this.db.prepare('PRAGMA table_info(herdr_goal_bindings)').all().some(c=>c.name==='baseline_hash');
    if (!hasBaseline()) { try { this.db.exec('ALTER TABLE herdr_goal_bindings ADD COLUMN baseline_hash TEXT'); } catch(error) { if(!hasBaseline()) throw error; } }
    if(!this.db.prepare('PRAGMA table_info(herdr_goal_bindings)').all().some(c=>c.name==='queued_result_path'))this.db.exec('ALTER TABLE herdr_goal_bindings ADD COLUMN queued_result_path TEXT');
    const hasHandoff=()=>this.db.prepare('PRAGMA table_info(herdr_goal_bindings)').all().some(c=>c.name==='user_handoff_run_id');
    if (!hasHandoff()) {
      try { this.db.exec('ALTER TABLE herdr_goal_bindings ADD COLUMN user_handoff_run_id TEXT'); }
      catch (error) { if (!hasHandoff()) throw error; }
    }
  }
  close(): void { this.db.close(); }
  binding(goalId: string): Binding | undefined {
    return this.db.prepare('SELECT * FROM herdr_goal_bindings WHERE goal_id=?').get(goalId) as unknown as Binding | undefined;
  }
  owns(goalId: string): boolean { return !!this.binding(goalId); }

  async handoff(goalId: string, action: 'take' | 'return'): Promise<{paneId: string; runId: string}> {
    const binding = this.binding(goalId);
    const goal = this.protocol.getGoal(goalId);
    const runId = goal.activeRunId;
    if (!binding?.session_json || !binding.delegation_id || !runId ||
        !['running', 'needs_reconciliation'].includes(goal.status)) {
      throw Error('只有已派发且尚未提交验收的 Herdr 会话可接手或交回');
    }
    const record = this.ledger.get(binding.delegation_id);
    if (record.runId !== runId || record.submitState !== 'confirmed') {
      throw Error('当前 Herdr 指令尚未确认，先核对本轮派发');
    }
    const agent = await this.herdr.getAgent(binding.pane_id);
    if (agent.paneId !== binding.pane_id || this.session(agent) !== binding.session_json) {
      throw Error('Herdr 会话已变化或无法核实，保留现有接手状态');
    }
    if (action === 'return' && !['idle', 'done'].includes(agent.state ?? '')) {
      throw Error('等 Herdr Agent 当前回合结束后再交回');
    }
    if (action === 'return' && binding.user_handoff_run_id !== runId) throw Error('此 run 尚未由用户接手');
    const changed = this.db.prepare(`UPDATE herdr_goal_bindings SET user_handoff_run_id=?
      WHERE goal_id=? AND delegation_id=? AND session_json=? AND user_handoff_run_id IS ?
      AND EXISTS (SELECT 1 FROM delivery_goals WHERE id=? AND active_run_id=? AND status IN ('running','needs_reconciliation'))`)
      .run(action === 'take' ? runId : null, goalId, binding.delegation_id, binding.session_json,
        binding.user_handoff_run_id, goalId, runId);
    if (!changed.changes) throw Error('任务或接手状态已变化，请重新核对');
    return {paneId: binding.pane_id, runId};
  }

  private requireAgentControl(goalId: string): void {
    if (this.binding(goalId)?.user_handoff_run_id) throw Error('当前 Herdr 会话由用户接手，请先交回主 Pi');
  }
  ownsDelegation(id: string): boolean {
    return !!this.ledger.registeredGoal(id);
  }
  /** 普通目标复用同一 task/run 登记常驻执行，不另建子目标。 */
  async execute(goalId:string, workspace:string, target?:string):Promise<DeliveryGoal> {
    const goal=this.protocol.getGoal(goalId),binding=this.binding(goalId);
    if(binding){
      if(target&&target!==binding.target&&target!==binding.pane_id)throw Error('目标已有常驻助手，请沿原绑定继续');
      if(!samePath(workspace, binding.workspace))throw Error('已有常驻绑定不能更换工作目录');
      if(goal.status==='planning')await this.resumeQueued(goalId);
      if(goal.status==='rework'&&this.protocol.hasPendingRework(goalId)) {
        // 显式执行才领取业务返工；先核对并释放原委派，不凭界面 idle 另派。
        await this.reconcile(goalId);
        return (await this.dispatch(goalId)).goal;
      }
      return this.protocol.getGoal(goalId);
    }
    if(goal.status!=='planning'||goal.activeRunId)throw Error('已有运行按原执行来源恢复，不能切换助手');
    let selected=target;
    if(!selected){
      const agents=(await this.herdr.listAgents()).filter(agent=>{
        const cwd=(agent.raw as {cwd?:unknown}).cwd;
        return agent.paneId!==process.env.HERDR_PANE_ID&&['idle','done'].includes(agent.state??'')&&
          typeof cwd==='string'&&existsSync(cwd)&&samePath(cwd, workspace);
      });
      if(agents.length!==1)throw Error('请由主 Agent 选择或通过 Herdr 启动常驻助手，再传 target 派发；未启动一次性 Pi');
      selected=agents[0]!.paneId ?? agents[0]!.name;
    }
    if(!selected)throw Error('未取得常驻助手身份');
    return (await this.submit({target:selected,prompt:goal.instruction,workspace,existingGoalId:goal.id,
      criteria:goal.acceptance,maxReworks:goal.maxReworks,deliveryFileName:goal.deliveryFileName??undefined})).goal;
  }

  async submit(input: HerdrGoalInput): Promise<{goal: DeliveryGoal; delegation: DelegationRecord}> {
    if (!input.prompt.trim()) throw Error('委派任务不能为空');
    const agent = await this.herdr.getAgent(input.target);
    if (!agent.paneId || agent.paneId === process.env.HERDR_PANE_ID) throw Error('委派必须绑定另一个 Agent 的 pane');
    const occupied = this.ledger.active(paneKey(input.target,agent.paneId));
    if (occupied.length) {
      const record = occupied[0]!;
      const bound = record.goalId ? this.binding(record.goalId) : undefined;
      if (bound && record.promptHash === hashText(input.prompt) &&
        (input.goalId===undefined || bound.parent_goal_id===input.goalId) &&
        (input.existingGoalId===undefined || bound.goal_id===input.existingGoalId) &&
        (input.workspace===undefined || resolve(input.workspace)===bound.workspace) &&
        (input.resultPath===undefined || resolve(input.resultPath)===resolve(record.resultPath!))) {
        const goal = this.protocol.getGoal(bound.goal_id);
        if ((!input.criteria && !input.acceptance || JSON.stringify(goal.acceptance)===JSON.stringify(this.criteria(input))) &&
          (input.maxReworks===undefined || goal.maxReworks===input.maxReworks) &&
          (input.deliveryFileName===undefined || goal.deliveryFileName===(input.deliveryFileName.trim() || null)) &&
          (input.pageDelivery===undefined || JSON.stringify(goal.pageDelivery ?? null)===JSON.stringify(input.pageDelivery))) {
          return {goal,delegation:record}; // a lost response is not permission to submit again
        }
      }
      throw Error('目标 pane 已有未结束或未知委派；不能重复派单');
    }
    if (!['idle','done'].includes(agent.state ?? '')) throw Error('目标 Agent 尚未就绪，不能登记新执行');
    if (!this.session(agent)) throw Error('Herdr 未提供 Agent 会话身份；启用状态上报后再登记，不凭 pane 状态接管任务');
    if (input.goalId && ['delivered','cancelled','abandoned'].includes(this.protocol.getGoal(input.goalId).status)) throw Error('不能关联已结束的父目标');
    const raw = agent.raw as {cwd?: unknown};
    const requested = input.workspace ?? (typeof raw.cwd === 'string' ? raw.cwd : '');
    if (!isAbsolute(requested) || !existsSync(requested)) throw Error('需可核对的 Agent 项目绝对目录 workspace');
    const workspace = canonicalPath(requested);
    if (workspace === parse(workspace).root || workspace.toLowerCase() === resolve(homedir()).toLowerCase()) throw Error('不能使用磁盘根或用户根目录执行任务');
    if (input.resultPath && (!isAbsolute(input.resultPath) || existsSync(input.resultPath))) throw Error('结果信封须使用尚不存在的绝对路径，不覆盖历史结果');
    for (const row of this.db.prepare('SELECT * FROM herdr_goal_bindings WHERE pane_id=? ORDER BY rowid DESC').all(agent.paneId) as unknown as Binding[]) {
      const old=this.protocol.getGoal(row.goal_id);
      const retryable=this.protocol.queuedExecutions().some(q=>q.goal_id===old.id&&q.mode==='herdr')||old.status==='planning' && !row.delegation_id ||
        old.status==='rework' && row.delegation_id && (this.ledger.get(row.delegation_id).submitState==='rejected' || this.protocol.hasPendingRework(old.id));
      if ((input.existingGoalId===undefined||row.goal_id===input.existingGoalId) && retryable && old.instruction===input.prompt && row.workspace===workspace && row.parent_goal_id===(input.goalId ?? null) &&
        JSON.stringify(old.acceptance)===JSON.stringify(this.criteria(input)) && old.maxReworks===(input.maxReworks ?? 2) &&
        old.deliveryFileName===(input.deliveryFileName ?? null) &&
        JSON.stringify(old.pageDelivery ?? null)===JSON.stringify(input.pageDelivery ?? null)) return this.dispatch(old.id,input.resultPath);
    }
    const goal = input.existingGoalId ? this.protocol.getGoal(input.existingGoalId) : this.protocol.createGoal({title:`Herdr 委派：${input.prompt.trim().split(/\r?\n/u)[0]!.slice(0,60)}`,
      instruction:input.prompt,reviewStrategy:'main-pi-review',maxReworks:input.maxReworks,
      deliveryFileName:input.deliveryFileName,acceptance:this.criteria(input),
      ...(input.pageDelivery ? {pageDelivery:input.pageDelivery} : {})});
    if(goal.status!=='planning'||goal.activeRunId)throw Error('常驻首次派发需要尚未运行的目标');
    this.db.prepare('INSERT INTO herdr_goal_bindings(goal_id,target,pane_id,workspace,parent_goal_id,session_json) VALUES(?,?,?,?,?,?)')
      .run(goal.id,input.target,agent.paneId,workspace,input.goalId ?? null,this.session(agent));
    return this.dispatch(goal.id,input.resultPath);
  }
  private async dispatch(goalId: string, resultPath?: string) {
    this.requireAgentControl(goalId);
    const binding = this.binding(goalId)!;
    if (!binding.session_json) throw Error('Herdr 会话身份缺失，不能继续派发');
    const goal = this.protocol.getGoal(goalId);
    if(goal.status==='planning'&&!goal.activeRunId)this.initialStartGuard?.(goalId);
    const schedule=this.protocol.scheduleForGoal(goalId);
    if(schedule&&schedule.state!=='dispatched')throw Error('定时安排尚未触发，不能执行');
    if(this.protocol.queuedExecutions().some(q=>q.goal_id===goalId&&q.mode==='herdr')) {
      const stored=this.db.prepare('SELECT queued_result_path FROM herdr_goal_bindings WHERE goal_id=?').get(goalId)?.queued_result_path;
      if(resultPath&&stored&&resolve(resultPath)!==resolve(String(stored)))throw Error('排队结果路径已固定，不能覆盖');
      resultPath=stored?String(stored):resultPath;
    }
    if (!['planning','rework'].includes(goal.status)) throw Error('当前目标不能重复提交');
    // 常驻 Agent 不能在派单时悄悄更换 cwd；新代码任务须已在专属 worktree 启动。
    // 历史 run 保留原目录，不能迁移旧产物和收据。
    const workspaces=new TaskWorkspaces(this.stateRoot);
    if(!goal.activeRunId||workspaces.get(goal.id)) {
      const agent=await this.herdr.getAgent(binding.pane_id);
      const actual=(agent.raw as {cwd?:unknown}).cwd;
      if(typeof actual!=='string'||!samePath(actual, binding.workspace))throw Error('Agent 实际目录缺失或与任务目录不一致');
      workspaces.prepare(goal.id,binding.workspace,undefined,true);
    }
    const prior = goal.activeRunId && this.protocol.getActiveRun(goal.id).hasEvidence ? this.protocol.getActiveRunEvidence(goal.id).artifacts.map(a=>a.path) : [];
    const acceptance = goal.acceptance.map(c=>`${c.id}: ${c.text}；${c.method}`).join('\n');
    let capacityWait=false;
    const record = await delegateAsync(this.herdr,this.ledger,{target:binding.pane_id,prompt:goal.instruction,
      goalId:goal.id,expected:{paneId:binding.pane_id,agentSession:JSON.parse(binding.session_json)},acceptance:`${acceptance}\n必须新建本轮非空报告作为 artifacts；未变化的旧文件只放 sources。` +
        (goal.status==='rework'?`\n修正主 Agent 的实际验收意见：${JSON.stringify(goal.verification)}`:''),
      ...(resultPath?{resultPath}:{}),
      extraInstructions: reserved => {
        const target=deliveryTarget({deliveryFileName:goal.deliveryFileName,workspace:binding.workspace,runId:reserved.runId!});
        return target?`本目标交付文件必须是 ${target.absolutePath}。artifacts 中必须包含此文件且同名项仅此一份；在本轮独立路径写入，不覆盖历史产物。`
          :`本轮报告写入 ${join(binding.workspace,'acceptance-reports',reserved.runId!,'report.md')}，业务 artifacts 都必须在项目目录内；未变化旧文件只放 sources。`;
      },
      onReserved: reserved => {
        this.requireAgentControl(goal.id);
        try {this.protocol.assertExecutionCapacity(goal.id,binding.workspace);}
        catch(error){if(error instanceof ExecutionCapacityWait)capacityWait=true;throw error;}
        // onReserved 在委托提交给 herdr 之前触发，正是「先记账、后执行」的位置：
        // 记录认领时间与派发目标指纹，崩溃后能判定该 run 已被认领而非从未启动。
        try {this.protocol.startRun(goal.id,'herdr-agent',binding.workspace,prior,reserved.runId!,{
          claim:{launchCommandHash:hash(JSON.stringify({
            goalId:goal.id,agent:'herdr-agent',workspace:binding.workspace,target:binding.pane_id,delegationId:reserved.id,
          }))},
        });}
        catch(error){if(error instanceof ExecutionCapacityWait)capacityWait=true;throw error;}
        this.db.prepare('UPDATE herdr_goal_bindings SET delegation_id=?,error=NULL WHERE goal_id=?').run(reserved.id,goal.id);
        const dir=join(this.stateRoot,goal.id,reserved.runId!,'coder');mkdirSync(dir,{recursive:true});
        const path=join(dir,'baseline.json');immutable(path,{goalId:goal.id,runId:reserved.runId,workspace:binding.workspace,files:baseline(binding.workspace,this.stateRoot)});
        this.db.prepare('UPDATE herdr_goal_bindings SET baseline_hash=? WHERE goal_id=?').run(hash(readFileSync(path)),goal.id);
      }});
    if(capacityWait&&record.submitState==='rejected') {
      this.db.prepare('UPDATE herdr_goal_bindings SET queued_result_path=? WHERE goal_id=?').run(resultPath??null,goal.id);
      this.protocol.queueExecution(goal.id,binding.workspace,0,'herdr');
      return {goal:this.protocol.getGoal(goal.id),delegation:record};
    }
    if (record.submitState !== 'confirmed') {
      this.db.prepare('UPDATE herdr_goal_bindings SET error=? WHERE goal_id=?').run(record.submitError,goal.id);
      const current=this.protocol.getGoal(goal.id);
      if (current.activeRunId) this.protocol.recordRunIssue(goal.id,current.activeRunId,record.submitError ?? '提交结果未知');
      if (record.submitState==='rejected' && current.activeRunId) {
        this.protocol.recoverInterruptedRun(goal.id,`Herdr 明确拒绝，未送出任务：${record.submitErrorCode} ${record.submitError}`,current.activeRunId);
      }
    }
    return {goal:this.protocol.getGoal(goal.id),delegation:record};
  }

  /**
   * herdr-direct 是任务文件派发协议的历史标识。
   *
   * 一次性任务默认在独立后台进程中运行 `run-supervisor.mjs`，监督器启动 Pi worker
   * 并在退出后写不可变 `result.json`。具名 Worker 使用 Herdr 会话，以便查看或接手。
   * 主 Agent 确定目标、工作树与验收标准，按本轮收据检查执行结果。
   *
   * 已存在 `herdr_goal_bindings` 的历史目标仍走常驻 Herdr Agent 的旧结果信封路径，
   * 不迁移、不重跑；这样旧目标的历史收据仍可按原协议核对。
   *
   * 两种路径都在提交前用 `startRun` 记账（认领指纹），容量满时持久排队并立即返回；
   * 启动响应丢失保留未知，等对账而不是重发。
   */
  async createDirectRun(input: {
    goalId: string; workspace?: string; baseRef?: string; prompt?: string;
    agentName?: string; reuseWorktree?: boolean; timeoutMs?: number;
  }): Promise<DirectDispatchResult> {
    const goal = this.protocol.getGoal(input.goalId);
    if (goal.dispatchMode !== 'herdr-direct') throw Error('目标不是 herdr-direct 派活方式');
    if (!['planning', 'rework'].includes(goal.status)) throw Error(`目标状态 ${goal.status}，不能开始新运行`);
    if (this.protocol.executionOwned(goal.id)) throw Error('目标执行已被领取');
    const spec = this.protocol.taskFileForGoal(goal.id);
    this.requireAgentControl(goal.id);
    if (goal.status === 'planning' && !goal.activeRunId) this.initialStartGuard?.(goal.id);
    const schedule = this.protocol.scheduleForGoal(goal.id);
    if (schedule && schedule.state !== 'dispatched') throw Error('定时安排尚未触发，不能执行');
    const source = input.workspace?.trim() || spec?.workspace;
    if (!source || !isAbsolute(source)) throw Error('workspace 必须是绝对项目路径');
    const prompt = (input.prompt ?? spec?.instruction ?? goal.instruction).trim();
    if (!prompt) throw Error('任务说明不能为空');
    const agentName = input.agentName?.trim() || spec?.agent_name || derivedAgentName(spec?.task_id ?? goal.id);
    const timeoutMs = input.timeoutMs ?? (spec?.timeout_seconds ?? 900) * 1000;
    // 工作树身份先建立并登记；后续 run 复用同一目录，不能中途换项目或基线。
    const workspace = new TaskWorkspaces(this.stateRoot).prepare(goal.id, source, input.baseRef ?? spec?.base_ref, input.reuseWorktree ?? false);
    try { this.protocol.assertExecutionCapacity(goal.id, workspace); }
    catch (error) {
      if (!(error instanceof ExecutionCapacityWait)) throw error;
      this.protocol.queueExecution(goal.id, workspace, timeoutMs, 'herdr', this.dispatchParameters(goal, prompt));
      return {goal: this.protocol.getGoal(goal.id), queued: true, runId: null, agentName: null, paneId: null, submitState: 'queued'};
    }
    // 显式选择 Codex/Claude 的新任务和历史常驻绑定走具名会话。
    if (spec?.worker_kind || this.binding(goal.id)) {
      const agent = await this.ensureDirectWorker(goal.id, agentName, workspace, spec?.worker_kind ?? 'pi');
      return this.dispatchDirect({goal, agent, workspace, prompt, timeoutMs, ...(spec ? {spec} : {})});
    }
    return this.dispatchRunner({goal, workspace, prompt, timeoutMs, ...(spec ? {spec} : {})});
  }

  private async ensureDirectWorker(goalId:string,name:string,workspace:string,kind:'pi'|'codex'|'claude'):Promise<HerdrAgent> {
    const prior=this.db.prepare('SELECT * FROM herdr_worker_starts WHERE goal_id=?').get(goalId);
    if(prior) {
      if(prior.name!==name||!samePath(String(prior.workspace),workspace))throw Error('Worker 启动身份已固定，不能更换名称或目录');
      if(!prior.pane_id)throw Error('Herdr 创建响应未知，保留启动意图；请人工核对，不重复创建 pane');
      const agent=await this.herdr.getAgent(String(prior.pane_id));
      const cwd=(agent.raw as {cwd?:unknown}).cwd;
      const session=this.session(agent);
      if(agent.paneId!==prior.pane_id||agent.name!==name||(kind!=='pi'&&agent.kind!==kind)||typeof cwd!=='string'||!samePath(cwd,workspace)||!session||
        (prior.session_json&&prior.session_json!==session))throw Error('Worker 启动结果或会话归属未知，不能接管或重启');
      this.db.prepare("UPDATE herdr_worker_starts SET state='ready',session_json=? WHERE goal_id=?").run(session,goalId);
      return agent;
    }
    const inserted=this.db.prepare('INSERT OR IGNORE INTO herdr_worker_starts(goal_id,name,workspace) VALUES(?,?,?)').run(goalId,name,workspace);
    if(!inserted.changes)throw Error('Worker 启动已被领取，请对账，不重复创建');
    const onPane = (paneId:string) => {
      this.db.prepare('UPDATE herdr_worker_starts SET pane_id=? WHERE goal_id=?').run(paneId,goalId);
    };
    const worktree = new TaskWorkspaces(this.stateRoot).get(goalId);
    // 只代为确认系统为本目标创建的 Git worktree，不确认调用方复用的工作目录。
    const confirmClaudeWorktree = kind === 'claude' && !!worktree?.gitCommonDir &&
      samePath(worktree.root, join(this.stateRoot, 'worktrees', goalId)) && samePath(worktree.cwd, workspace);
    const agent = kind === 'pi'
      ? await this.herdr.ensurePiAgent(name, workspace, {env: workerEnvironment(), args: WORKER_PI_ARGS, onPane})
      : await this.herdr.ensureAgent(name, workspace, kind, {onPane, confirmClaudeWorktree});
    if (kind !== 'pi' && (agent.kind !== kind || agent.paneId !== this.db.prepare(
      'SELECT pane_id FROM herdr_worker_starts WHERE goal_id=?').get(goalId)?.pane_id)) {
      throw Error('Herdr 返回的 Worker 与本次启动记录不符');
    }
    const session=this.session(agent);
    if(!agent.paneId||!session)throw Error('Worker 启动缺少 pane 或会话身份，保留未知');
    this.db.prepare("UPDATE herdr_worker_starts SET pane_id=?,session_json=?,state='ready' WHERE goal_id=?").run(agent.paneId,session,goalId);
    return agent;
  }

  /**
   * 同一目标的后续一轮：每次新建 run，不复用旧 run 的结果。
   *
   * 新 herdr-direct 目标没有常驻 Agent 绑定，直接启动下一轮一次性 runner；
   * 历史绑定目标仍复用原 Herdr Agent 会话。两条路径都以 `startRun` 的认领记录为准，
   * 上一轮未核对结束时不能凭状态重发。
   */
  async recordExternalRun(input: {goalId: string; prompt: string; timeoutMs?: number}): Promise<DirectDispatchResult> {
    const goal = this.protocol.getGoal(input.goalId);
    const binding = this.binding(input.goalId);
    if (!binding) {
      if (goal.dispatchMode !== 'herdr-direct') throw Error('缺少 Herdr Agent 绑定，不能登记后续 run');
      if (!['planning', 'rework'].includes(goal.status)) throw Error(`目标状态 ${goal.status}，不能登记后续 run`);
      if (!input.prompt.trim()) throw Error('任务说明不能为空');
      if (this.protocol.executionOwned(goal.id)) throw Error('目标执行已被领取');
      const spec = this.protocol.taskFileForGoal(goal.id);
      const timeoutMs = input.timeoutMs ?? (spec?.timeout_seconds ?? 900) * 1000;
      const priorRun = goal.activeRunId ? this.protocol.getActiveRun(goal.id) : undefined;
      const workspace = priorRun?.workspace ?? new TaskWorkspaces(this.stateRoot).get(goal.id)?.cwd;
      if (spec?.worker_kind || !workspace) {
        // 还没有工作树（例如首次排队后显式重试）：按任务包重新建立，不能把源目录当隔离目录。
        return this.createDirectRun({goalId: goal.id, ...(spec?.workspace ? {workspace: spec.workspace} : {}),
          prompt: input.prompt, timeoutMs});
      }
      if (!isAbsolute(workspace)) throw Error('已登记的隔离工作区不是绝对路径');
      return this.dispatchRunner({goal, workspace, prompt: input.prompt, timeoutMs, ...(spec ? {spec} : {})});
    }
    this.requireAgentControl(goal.id);
    if (!['planning', 'rework'].includes(goal.status)) throw Error(`目标状态 ${goal.status}，不能登记后续 run`);
    if (!input.prompt.trim()) throw Error('任务说明不能为空');
    if (this.protocol.executionOwned(goal.id)) throw Error('目标执行已被领取');
    // 上一轮委派未结束时同一 pane 只能有一个活跃任务：必须先由对账核对结果并释放占用。
    if (binding.delegation_id) {
      const prior = this.ledger.get(binding.delegation_id);
      if (['intent', 'confirmed', 'unknown'].includes(prior.submitState)) throw Error('上一轮委派尚未核对结束，不能在同一 Agent 上重复派单');
    }
    const agent = await this.herdr.getAgent(binding.pane_id);
    if (agent.paneId !== binding.pane_id || this.session(agent) !== binding.session_json || !['idle', 'done'].includes(agent.state ?? '')) {
      throw Error('Herdr Agent 会话已变化或仍忙，不能登记后续 run');
    }
    const spec = this.protocol.taskFileForGoal(goal.id);
    const timeoutMs = input.timeoutMs ?? (spec?.timeout_seconds ?? 900) * 1000;
    return this.dispatchDirect({goal, agent, workspace: binding.workspace, prompt: input.prompt,
      timeoutMs, ...(spec ? {spec} : {})});
  }

  /** 提交本轮：先记账、后提交；结果路径与结果信封沿用既有委派协议。 */
  private async dispatchDirect(input: {
    goal: DeliveryGoal; agent: HerdrAgent; workspace: string; prompt: string; timeoutMs: number; spec?: TaskFile;
  }): Promise<DirectDispatchResult> {
    const {goal, agent, workspace, prompt, timeoutMs, spec} = input;
    if (!agent.paneId) throw Error('Herdr 没有返回 pane id');
    const paneId = agent.paneId;
    const agentLabel = agent.name ?? paneId;
    const actual = (agent.raw as {cwd?: unknown}).cwd;
    if (typeof actual !== 'string' || !samePath(actual, workspace)) throw Error('Herdr Agent 的实际目录与工作树不一致');
    const session = this.session(agent);
    if (!session) throw Error('Herdr 未提供 Agent 会话身份');
    const prior = this.binding(goal.id);
    if (prior && (prior.pane_id !== paneId || prior.session_json !== session || !samePath(prior.workspace, workspace))) throw Error('目标已绑定其他 Herdr Agent 或工作区');
    const priorArtifacts = goal.activeRunId && this.protocol.getActiveRun(goal.id).hasEvidence
      ? this.protocol.getActiveRunEvidence(goal.id).artifacts.map(a => a.path) : [];
    // 常驻会话也可能承载基础设施续作：启动事务同样要重算证据指纹。
    const continuation = this.protocol.pendingContinuation(goal.id);
    const acceptance = goal.acceptance.map(c => `${c.id}: ${c.text}；${c.method}`).join('\n') +
      '\n必须新建本轮非空报告作为 artifacts；未变化的旧文件只放 sources。' +
      (goal.status === 'rework' ? `\n修正主 Agent 的实际验收意见：${JSON.stringify(goal.verification)}` : '');
    let capacityWait = false;
    const record = await delegateAsync(this.herdr, this.ledger, {
      target: paneId,
      expected: {paneId, agentSession: JSON.parse(session)},
      prompt,
      acceptance,
      goalId: goal.id,
      timeoutMs,
      extraInstructions: reserved => this.directInstructions(goal, workspace, reserved.runId!, spec),
      onReserved: reserved => {
        this.requireAgentControl(goal.id);
        try { this.protocol.assertExecutionCapacity(goal.id, workspace); }
        catch (error) { if (error instanceof ExecutionCapacityWait) capacityWait = true; throw error; }
        try {
          this.protocol.startRun(goal.id, 'herdr-agent', workspace, priorArtifacts, reserved.runId!, {
            claim: {launchCommandHash: hash(JSON.stringify({goalId: goal.id, agent: 'herdr-agent', workspace,
              target: agentLabel, paneId}))},
            ...(continuation ? {revalidateContinuation: () => {
              const fresh = collectRecoveryAssessment({protocol: this.protocol, stateRoot: this.stateRoot, goalId: goal.id,
                processProbe: this.processProbe, descendantProbe: this.descendantProbe,
                continuationStartToken: randomUUID()});
              return {fingerprint: fresh.fingerprint, executable: fresh.action === 'handoff-check' && fresh.executable,
                blockers: fresh.blockers};
            }} : {}),
          });
        } catch (error) {
          if (error instanceof ExecutionCapacityWait) capacityWait = true;
          else if (continuation) this.protocol.invalidateContinuation(goal.id, continuation.intentId, error instanceof Error ? error.message : String(error));
          throw error;
        }
        const dir = join(this.stateRoot, goal.id, reserved.runId!, 'coder');
        mkdirSync(dir, {recursive: true});
        writeFileSync(join(dir, 'prompt.txt'), prompt, {flag: 'wx'});
        if (spec) immutable(join(dir, 'task-file.json'), spec);
        const baselinePath = join(dir, 'baseline.json');
        immutable(baselinePath, {goalId: goal.id, runId: reserved.runId, workspace, files: baseline(workspace, this.stateRoot)});
        const baselineHash = hash(readFileSync(baselinePath));
        if (prior) {
          this.db.prepare('UPDATE herdr_goal_bindings SET session_json=?,delegation_id=?,baseline_hash=?,error=NULL WHERE goal_id=?')
            .run(session, reserved.id, baselineHash, goal.id);
        } else {
          this.db.prepare('INSERT INTO herdr_goal_bindings(goal_id,target,pane_id,workspace,parent_goal_id,session_json,delegation_id,baseline_hash) VALUES(?,?,?,?,?,?,?,?)')
            .run(goal.id, agentLabel, paneId, workspace, null, session, reserved.id, baselineHash);
        }
      },
    });
    if (capacityWait && record.submitState === 'rejected') {
      this.protocol.queueExecution(goal.id, workspace, timeoutMs, 'herdr', this.dispatchParameters(goal, prompt));
      return {goal: this.protocol.getGoal(goal.id), queued: true, runId: null, agentName: null, paneId, submitState: 'queued'};
    }
    if (record.submitState !== 'confirmed') {
      this.db.prepare('UPDATE herdr_goal_bindings SET error=? WHERE goal_id=?').run(record.submitError, goal.id);
      const current = this.protocol.getGoal(goal.id);
      if (current.activeRunId) this.protocol.recordRunIssue(goal.id, current.activeRunId, record.submitError ?? '提交结果未知');
      if (record.submitState === 'rejected' && current.activeRunId) {
        this.protocol.recoverInterruptedRun(goal.id, `Herdr 明确拒绝，未送出任务：${record.submitErrorCode} ${record.submitError}`, current.activeRunId);
      }
    }
    return {goal: this.protocol.getGoal(goal.id), queued: false, runId: record.runId,
      agentName: agent.name ?? null, paneId, submitState: record.submitState === 'confirmed' ? 'confirmed' : record.submitState === 'unknown' ? 'unknown' : 'rejected'};
  }

  /**
   * 启动一轮一次性 runner（新 herdr-direct 路径）。
   *
   * 顺序固定为：先 `startRun` 落库认领指纹，再写本轮派发证据，最后交给
   * EvidenceRunner 启动监督器，默认使用独立后台进程。启动失败保持待核对：
   * 保留 run，记录待核对，等收据或人工核查。
   */
  private async dispatchRunner(input: {
    goal: DeliveryGoal; workspace: string; prompt: string; timeoutMs: number; spec?: TaskFile;
  }): Promise<DirectDispatchResult> {
    const {goal, workspace, prompt, timeoutMs, spec} = input;
    const dispatch = this.dispatchParameters(goal, prompt);
    const launchRunner = this.runner.launch?.bind(this.runner);
    if (!launchRunner) throw Error('当前 Runner 不支持后台启动，不能派发 herdr-direct');
    const schedule = this.protocol.scheduleForGoal(goal.id);
    if (schedule && schedule.state !== 'dispatched') throw Error('定时安排尚未触发，不能执行');
    if (goal.status === 'planning' && !goal.activeRunId) this.initialStartGuard?.(goal.id);
    // 运行时不可用时在记账前失败；否则要留下一个永远等不到监督器的 run 等人工核对。
    if (this.runner instanceof EvidenceRunner && !this.protocol.workerLaunch(goal.id)) this.runner.assertReady();
    const runId = randomUUID();
    const dir = join(this.stateRoot, goal.id, runId, 'coder');
    const priorArtifacts = goal.activeRunId && this.protocol.getActiveRun(goal.id).hasEvidence
      ? this.protocol.getActiveRunEvidence(goal.id).artifacts.map(a => a.path) : [];
    // 已核查登记的基础设施续作：启动事务内重算证据指纹，避免核查后产物变化仍沿用旧报告。
    const continuation = this.protocol.pendingContinuation(goal.id);
    try {
      this.protocol.startRun(goal.id, 'pi-runner', workspace, priorArtifacts, runId, {
        budgetMs: timeoutMs,
        herdrDispatch: dispatch,
        claim: {launchCommandHash: hash(JSON.stringify({
          goalId: goal.id, runId, workspace, timeoutMs, agent: 'pi-runner', mode: 'herdr-direct',
        }))},
        ...(continuation ? {revalidateContinuation: () => {
          const fresh = collectRecoveryAssessment({protocol: this.protocol, stateRoot: this.stateRoot, goalId: goal.id,
            processProbe: this.processProbe, descendantProbe: this.descendantProbe,
            // 本次派发不持有执行租约；临时令牌只用于让评估按“续作尚未启动”核对旧执行的停止证明。
            continuationStartToken: randomUUID()});
          return {fingerprint: fresh.fingerprint, executable: fresh.action === 'handoff-check' && fresh.executable,
            blockers: fresh.blockers};
        }} : {}),
      });
    } catch (error) {
      if (error instanceof ExecutionCapacityWait) {
        this.protocol.queueExecution(goal.id, workspace, timeoutMs, 'herdr', dispatch);
        return {goal: this.protocol.getGoal(goal.id), queued: true, runId: null, agentName: null, paneId: null, submitState: 'queued'};
      }
      // 启动前核查失败：撤回未消费的意图并交回核查，保留报告与旧收据，不能每 tick 重试同一份失效证据。
      if (continuation) this.protocol.invalidateContinuation(goal.id, continuation.intentId, error instanceof Error ? error.message : String(error));
      throw error;
    }
    let paneId: string | null = null;
    try {
      mkdirSync(dir, {recursive: true});
      if (spec) immutable(join(dir, 'task-file.json'), spec);
      // 原始任务说明与验收标准单独留档：prompt.txt 还会被 EvidenceRunner 追加通用契约。
      immutable(join(dir, 'direct-dispatch.json'), {
        version: 1, goalId: goal.id, runId, workspace, prompt, timeoutMs,
        acceptance: goal.acceptance, ...(spec ? {taskId: spec.task_id} : {}),
      });
      const delivery = deliveryTarget({deliveryFileName: goal.deliveryFileName, workspace, runId,
        mobileHtml: Boolean(goal.pageDelivery)});
      const launch = this.protocol.workerLaunch(goal.id);
      // 认领时间随请求进入 request.json，监督器原样写回收据；对账时与本 run 的登记值比对。
      const claimedAt = this.protocol.getActiveRun(goal.id).runnerStartedAt;
      const request: RunnerRequest = {
        goalTitle: goal.title,
        taskId: goal.id, runId, phase: 'coder', cwd: workspace, dir,
        prompt: this.runnerPrompt(goal, workspace, runId, dir, prompt, spec),
        timeoutMs,
        ...(claimedAt ? {startedAt: claimedAt} : {}),
        ...(delivery ? {delivery} : {}),
        ...(launch ? {launch} : {}),
      };
      await launchRunner(request);
      try {
        const host = JSON.parse(readFileSync(join(dir, 'herdr-host.json'), 'utf8')) as {paneId?: unknown};
        if (typeof host.paneId === 'string') paneId = host.paneId;
      } catch { /* detached 宿主没有 herdr-host.json；pane 不是收据 */ }
      return {goal: this.protocol.getGoal(goal.id), queued: false, runId, agentName: 'pi-runner',
        paneId, submitState: 'confirmed'};
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try { this.protocol.recordRunIssue(goal.id, runId, `Runner 启动未确认：${message}`); } catch { /* 保留收据缺口 */ }
      return {goal: this.protocol.getGoal(goal.id), queued: false, runId, agentName: 'pi-runner',
        paneId, submitState: 'unknown'};
    }
  }

  private dispatchParameters(goal: DeliveryGoal, prompt: string) {
    return {parentRunId: goal.activeRunId, prompt: prompt.trim()};
  }

  /** 一次性 runner 的任务书：只描述任务与结果契约，不承诺 pane 状态或自述是完成证据。 */
  private runnerPrompt(goal: DeliveryGoal, workspace: string, runId: string, dir: string, runPrompt: string, spec?: TaskFile): string {
    const acceptance = goal.acceptance.map((c, i) => `${c.id ?? i + 1}. ${c.text}（${c.required === false ? '可选' : '必选'}；${c.method ?? '实际检查'}）`).join('\n');
    const delivery = deliveryTarget({deliveryFileName: goal.deliveryFileName, workspace, runId,
      mobileHtml: Boolean(goal.pageDelivery)});
    const report = join(workspace, 'acceptance-reports', runId, 'report.md');
    const checker = fileURLToPath(new URL('./check-result.mjs', import.meta.url)).replace(/\\/gu, '/');
    const prior = goal.verification as {passed?: boolean; evidence?: string} | null;
    const rework = prior?.passed === false
      ? `\n上一轮未通过，请修复这些具体问题并重新检查全部标准：\n${prior.evidence ?? '（缺少验收意见）'}\n` : '';
    // 续作 run 必须拿到核查后的起始成果与缺项，否则看不到「哪些旧文件要原样保留」。
    const continuation = this.protocol.continuationForRun(goal.id, runId);
    const inherited = continuation
      ? ['[基础设施续作] 上一 run 因执行超时中断。已核查的起始成果（未改动时也可登记为产物，不要为制造变化而改写）：',
        ...(continuation.report.inheritance.map(item => `- ${item.path}：${item.mode === 'revise'
          ? '允许修订；新内容必须重新自检并提交当前 run 的产物证据' : '原样保留，不得修改；发现问题应报告缺口，不能违反该约束'}`)),
        `缺项：${continuation.report.missing.join('；') || '见续作指令'}`,
        `续作指令：${continuation.report.nextInstruction}`,
        '只修改缺项与明确允许修订的文件；原样保留要求优先于续作指令中的修改建议，冲突时报告缺口。全部原验收标准仍然有效。',
      ].join('\n') : '';
    return [
      `你是单次任务执行 Agent。完成任务：${goal.instruction}`,
      `验收要求：\n${acceptance}`,
      `结果文件：${join(dir, 'coder-result.json')}`,
      `必填字段：taskId=${JSON.stringify(goal.id)}、runId=${JSON.stringify(runId)}、reason="goal_complete"、summary（单个字符串）、artifacts（非空数组，每项为相对当前目录的路径；必须是本轮真实新建或内容变化过的非空文件；不要把结果文件或运行证据列为产物）、checks（可选数组，每项 {name, passed, details}）。`,
      `退出前自检：node ${checker} ${dir}`,
      delivery
        ? `交付约束：artifacts 中必须恰好有一条文件名为 ${delivery.fileName} 的产物；推荐写入 ${delivery.absolutePath}，不要覆盖历史产物。`
        : `如需写报告，使用本轮独立路径 ${report}；不要覆盖历史报告。`,
      `隔离工作区：${workspace}。只修改当前目录；结果说明分支与基线，不能声称已合并回原项目。`,
      spec ? `任务文件 ${spec.task_id} 已登记且内容固定，不再读取本地文件的新版本。` : '',
      inherited,
      rework,
      runPrompt.trim() !== goal.instruction.trim() ? '本轮执行补充（结合原任务和验收标准执行）：\n' + runPrompt.trim() : '',
      '完成后退出。',
    ].filter(Boolean).join('\n');
  }

  /** 结果必须写在项目目录内；声明了交付文件时使用本轮专属路径，避免覆盖历史产物。 */
  private directInstructions(goal: DeliveryGoal, workspace: string, runId: string, spec?: TaskFile): string {
    const target = deliveryTarget({deliveryFileName: goal.deliveryFileName ?? undefined, workspace, runId});
    const continuation = this.protocol.continuationForRun(goal.id, runId);
    const inherited = continuation
      ? ['[基础设施续作] 上一 run 因执行超时中断；已核查的起始成果如下，未改动时也可登记为产物：',
        ...continuation.report.inheritance.map(item => `- ${item.path}：${item.mode === 'revise'
          ? '允许修订；新内容必须重新自检并提交当前 run 的产物证据' : '原样保留，不得修改；发现问题应报告缺口'}`),
        `缺项：${continuation.report.missing.join('；') || '见续作指令'}`,
        `续作指令：${continuation.report.nextInstruction}`,
        '原样保留要求优先于续作指令；全部原验收标准仍然有效。',
      ].join('\n') : '';
    return [
      target ? `本目标交付文件必须是 ${target.absolutePath}。artifacts 中必须包含此文件且同名项仅此一份；不要覆盖历史产物。`
        : `本轮报告写入 ${join(workspace, 'acceptance-reports', runId, 'report.md')}，业务 artifacts 都必须在项目目录内；未变化旧文件只放 sources。`,
      `当前目录是本轮独立工作树 ${workspace}。只修改当前目录；结果说明分支与基线，不能声称已合并回原项目。`,
      spec ? `任务文件 ${spec.task_id} 已登记且内容固定，不再读取本地文件的新版本。` : '',
      inherited,
    ].filter(Boolean).join('\n');
  }

  /**
   * 容量释放后的唯一接续入口。
   *
   * 首次派发在排队前还没有绑定：按已登记的任务包重建工作树与 Worker 身份。
   * 真正的「只派一次」由 startRun 的事务保证：它在写 run 的同一个事务里删除排队行，
   * 所以重复 tick、崩溃重启都不会送出第二个 prompt。
   */
  async resumeQueued(goalId:string):Promise<void> {
    const queued = this.protocol.queuedHerdrExecution(goalId);
    if (!queued) return;
    const binding=this.binding(goalId);
    if(!binding) {
      const spec = this.protocol.taskFileForGoal(goalId);
      const goal = this.protocol.getGoal(goalId);
      const prompt = queued.run_prompt ?? goal.instruction;
      const result = spec
        ? await this.createDirectRun({goalId, workspace: queued.workspace, prompt, timeoutMs: queued.timeout_ms})
        : await this.dispatchRunner({goal, workspace: queued.workspace, prompt, timeoutMs: queued.timeout_ms});
      if(!result.queued&&result.submitState!=='confirmed') throw Error(`排队任务重新提交未确认：${result.submitState}`);
      return;
    }
    try {this.protocol.assertExecutionCapacity(goalId,binding.workspace);}catch(error){if(error instanceof ExecutionCapacityWait)return;throw error;}
    const agent=await this.herdr.getAgent(binding.pane_id);
    if(agent.paneId!==binding.pane_id||this.session(agent)!==binding.session_json||!['idle','done'].includes(agent.state??''))throw Error('排队 Agent 会话变化或仍忙，保留等待，不接管其他执行');
    const spec = this.protocol.taskFileForGoal(goalId);
    if (spec?.worker_kind) {
      const result = await this.recordExternalRun({goalId, prompt: queued.run_prompt ?? spec.instruction, timeoutMs: queued.timeout_ms});
      if (!result.queued && result.submitState !== 'confirmed') throw Error(`排队任务重新提交未确认：${result.submitState}`);
      return;
    }
    const stored=this.db.prepare('SELECT queued_result_path FROM herdr_goal_bindings WHERE goal_id=?').get(goalId);
    await this.dispatch(goalId,stored?.queued_result_path?String(stored.queued_result_path):undefined);
  }

  /**
   * 新 herdr-direct 目标的收据对账。
   *
   * 只读本轮目录下的 result.json：没有收据就保留 running，不按 pane 的 idle/done 推断成败；
   * 有收据才区分成功、业务/基础设施失败、启动前失败与取消。重复调用必须幂等：
   * 已进入验收或结束的目标不再提交，已记录待核对的目标不重复告警。
   */
  private async reconcileRunner(goalId: string): Promise<DeliveryGoal> {
    let goal = this.protocol.getGoal(goalId);
    if (!goal.activeRunId) throw Error('目标还没有活动运行');
    const run = this.protocol.getActiveRun(goalId);
    if (run.agent !== 'pi-runner') throw Error(`当前 run 不是 pi-runner（${run.agent}），不能用 runner 收据对账`);
    const dir = join(this.stateRoot, goalId, run.id, 'coder');
    const request = {dir, taskId: goalId, runId: run.id, phase: 'coder' as const,
      ...(run.runnerStartedAt ? {startedAt: run.runnerStartedAt} : {})};
    const path = join(dir, 'result.json');
    if (!existsSync(path)) {
      // 没有收据时先看监督器是否已证实消失：不能因为“看起来还在跑”就永远静默等待。
      // 只有进程身份证明它已退出才登记待核对；仍在运行或无法核实都保持 running。
      if (goal.status === 'running') {
        const lost = this.supervisorLost(dir, goalId, run.id);
        // 探针与收据写入存在竞争：核查期间收据落地就按正常收据路径处理。
        if (lost && !existsSync(path)) {
          this.protocol.recordRunIssue(goalId, run.id, this.supervisorLostIssue(lost));
        }
      }
      return this.protocol.getGoal(goalId);
    }
    const fact = readRunnerExit(request);
    if (goal.status === 'cancelling') {
      const neverLaunched = fact.reason === 'preflight_error' && !fact.launchAttempted &&
        fact.identity === null && fact.exitCode === null && fact.signal === null;
      const hasExit = Number.isInteger(fact.exitCode) || (typeof fact.signal === 'string' && fact.signal.length > 0);
      if (!neverLaunched && !hasExit) throw Error('停止中，缺少退出证据');
      return this.protocol.confirmCancellation(goalId, run.id);
    }
    if (!['running', 'needs_reconciliation'].includes(goal.status)) return goal;
    if (!fact.businessOk) {
      // 已证实启动前失败：保留收据，换出新 run，不把基础设施故障算作业务返工。
      if (fact.reason === 'preflight_error' && !fact.launchAttempted && fact.identity === null && fact.exitCode === null) {
        return this.protocol.recoverInterruptedRun(goalId, `已确认启动前失败；保留原收据 ${path}：${fact.error ?? fact.reason}`, run.id);
      }
      // 已经待核对的目标不再重复发事件；待人工核查后才允许重试或返工。
      if (goal.status === 'running') this.protocol.recordRunIssue(goalId, run.id, this.receiptIssue(fact));
      return this.protocol.getGoal(goalId);
    }
    const receipt = this.runner.read(request);
    goal = this.protocol.submitRun(goalId, run.id, {
      ...receipt.business,
      runnerReceipt: path,
      artifacts: receipt.artifacts.map(a => a.path),
    });
    return goal;
  }

  /**
   * 收据缺失时核实监督器是否已经退出。
   *
   * 只认两种可以证明的消失：`supervisor.json` 记录的身份按创建时间核对已不在，
   * 或 `host-started.json` 记录的 PID 已不存在。PID 被复用、查询失败、没有身份记录
   * 都保留未知（返回 null），不能把“查不到”当成执行中断。
   */
  private supervisorLost(dir: string, goalId: string, runId: string): {detail: string; worker: ProcessObservation | null} | null {
    const readRecord = (name: string): Record<string, unknown> | null => {
      try {
        const value = JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown;
        return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
      } catch { return null; }
    };
    const owned = (record: Record<string, unknown> | null): boolean => record?.taskId === goalId && record.runId === runId;
    const workerRecord = readRecord('process.json');
    const worker = workerRecord && owned(workerRecord) && workerRecord.identity
      ? observeProcessIdentity(workerRecord.identity as ProcessIdentity, this.processProbe) : null;
    const supervisor = readRecord('supervisor.json');
    if (supervisor && owned(supervisor) && supervisor.identity) {
      const observed = observeProcessIdentity(supervisor.identity as ProcessIdentity, this.processProbe);
      return provedGone(observed) ? {detail: observed.detail, worker} : null;
    }
    // detached 宿主没有 host-started.json；Herdr 宿主用它记录监督器 PID，
    // 覆盖 supervisor.json 尚未落盘就被打断的启动窗口。
    const host = readRecord('host-started.json');
    const pid = Number(host?.supervisorPid);
    if (host && owned(host) && Number.isInteger(pid) && pid > 0) {
      try {
        if (!this.processProbe.inspect(pid).exists) return {detail: `宿主记录的监督器 PID ${pid} 已不存在`, worker};
      } catch { return null; }
    }
    return null;
  }

  /** 失联告警只陈述已核实的进程事实；worker 仍可能活着时明确指出，避免被当成可安全重跑。 */
  private supervisorLostIssue(lost: {detail: string; worker: ProcessObservation | null}): string {
    const worker = lost.worker
      ? `worker ${lost.worker.state === 'same_process_alive' ? '仍在运行'
        : lost.worker.state === 'unverifiable' ? '状态不可核实' : '已不在运行'}（${lost.worker.detail}）`
      : '没有可核实的 worker 身份记录';
    return `Runner 监督器已退出且没有 result.json：${lost.detail}；${worker}。保留不确定，不自动重发；核对进程与工作区后再显式恢复。`;
  }

  /** 失败收据只描述已核实的事实；不把退出码当成业务结论，也不自动重发。 */
  private receiptIssue(fact: RunnerExitFact): string {
    const parts = [`Runner 未产出可提交结果：reason=${fact.reason}`, fact.error ? `错误：${fact.error}` : ''];
    if (fact.failure) parts.push(`失败类别=${fact.failure.category}/${fact.failure.kind}；${fact.failure.detail}`);
    if (fact.exitCode !== null) parts.push(`退出码=${fact.exitCode}`);
    else if (fact.signal) parts.push(`信号=${fact.signal}`);
    if (fact.drift && Object.keys(fact.drift).length) parts.push(`drift=${JSON.stringify(fact.drift)}`);
    return parts.filter(Boolean).join('；');
  }

  /** One idempotent reconciliation; no lost CLI response or lease expiry resubmits a prompt. */
  async reconcile(goalId: string): Promise<DeliveryGoal> {
    try { return await this.reconcileCurrent(goalId); }
    catch(error) {
      const goal=this.protocol.getGoal(goalId);
      if (goal.status==='running' && goal.activeRunId && !this.binding(goalId)?.user_handoff_run_id) this.protocol.recordRunIssue(goalId,goal.activeRunId,String(error));
      throw error;
    }
  }
  private async reconcileCurrent(goalId: string): Promise<DeliveryGoal> {
    const binding = this.binding(goalId);
    if (!binding) {
      const goal = this.protocol.getGoal(goalId);
      // 新 herdr-direct 目标没有常驻 Agent 绑定，只按一次性 runner 收据对账。
      if (goal.dispatchMode !== 'herdr-direct') throw Error('目标不属于已登记 Herdr 委派');
      return this.reconcileRunner(goalId);
    }
    let goal = this.protocol.getGoal(goalId);
    if (binding.user_handoff_run_id) return goal;
    if (!binding.delegation_id) return goal; // crash before reservation: explicit recovery needed
    const record = this.ledger.get(binding.delegation_id);
    if (record.runId !== goal.activeRunId) throw Error('Herdr 绑定不是当前 run，保留不确定状态');
    if (['running','needs_reconciliation'].includes(goal.status)) {
      if (!record.resultPath || !existsSync(record.resultPath)) {
        const agent=await this.herdr.getAgent(binding.pane_id);
        if (!binding.session_json || agent.paneId!==binding.pane_id || this.session(agent)!==binding.session_json) throw Error('Herdr Agent 会话已更换或归属不明，不能接管或停止新会话');
        if (this.binding(goalId)?.user_handoff_run_id) return this.protocol.getGoal(goalId);
        const state=agent.state ?? 'unknown';
        this.protocol.recordObservation(goal.id,record.runId!,state);
        // pane 停在审批/提问界面不是“还在跑”：转 blocked 并保留进程，等用户处理后按观察恢复。
        if (state==='blocked') {
          if (goal.status==='running') return this.protocol.markBlocked(goal.id,record.runId!,'herdr','Herdr pane 停在等待输入或审批的界面');
          return this.protocol.getGoal(goal.id);
        }
        const settled=['idle','done'].includes(state);
        if (settled && goal.status==='running') this.protocol.recordRunIssue(goal.id,record.runId!,'Herdr 当前轮已 idle/done，但缺少本轮结果，不能确认成功或重派');
        return this.protocol.getGoal(goal.id);
      }
      const result=readResult(record.resultPath);
      if (result.outcome==='blocked') throw Error('助手报告受阻，需要核对原因；不消耗业务返工');
      const path=join(this.stateRoot,goal.id,record.runId!,'coder','herdr-result.json');
      const beforePath=join(dirname(path),'baseline.json');
      const before=JSON.parse(readFileSync(beforePath,'utf8'));
      const after=baseline(binding.workspace,this.stateRoot);
      for (const ref of result.artifacts) {
        const current=artifact(ref.path,binding.workspace);
        if (before.files[current.path]===current.sha256) throw Error('Herdr result requires fresh changed artifacts');
      }
      const driftPath=join(dirname(path),'drift.json');
      if (!existsSync(driftPath)) immutable(driftPath,{goalId:goal.id,runId:record.runId,workspace:binding.workspace,...diffBaseline(before.files,after)});
      const proof: HerdrExecutionEvidence={kind:'herdr-result',goalId:goal.id,runId:record.runId!,delegationId:record.id,
        paneId:binding.pane_id,resultPath:record.resultPath,resultVersion:result.resultVersion,resultHash:resultHash(result),
        baselinePath:beforePath,baselineHash:hash(readFileSync(beforePath)),driftPath,driftHash:hash(readFileSync(driftPath))};
      mkdirSync(dirname(path),{recursive:true});
      const bytes=JSON.stringify(proof);
      try { immutable(path,proof); }
      catch(error) {if ((error as NodeJS.ErrnoException).code!=='EEXIST' || JSON.stringify(JSON.parse(readFileSync(path,'utf8')))!==bytes) throw error;}
      goal=this.protocol.submitRun(goal.id,record.runId!,{herdrReceipt:path,summary:result.summary,
        artifacts:result.artifacts.map(a=>a.path),checks:result.checks.map(c=>({name:c.name,passed:c.passed,details:c.evidence}))});
    }
    let agent: HerdrAgent;
    try {
      agent=await this.herdr.getAgent(binding.pane_id);
      if (!binding.session_json || agent.paneId!==binding.pane_id || this.session(agent)!==binding.session_json) throw Error('Herdr Agent 会话已更换或归属不明，不能接管或停止新会话');
    } catch(error) {
      if (['executed','verifying','accepted','delivered','blocked'].includes(goal.status)) return goal;
      throw error;
    }
    if (this.binding(goalId)?.user_handoff_run_id) return this.protocol.getGoal(goalId);
    this.protocol.recordObservation(goal.id,record.runId!,agent.state ?? 'unknown');
    // 用户处理完审批/提问后 pane 恢复工作：同一来源、同一 run 才回到 running。
    if (goal.status==='blocked' && goal.blockOrigin==='herdr' && ['working','running'].includes(agent.state ?? ''))
      return this.protocol.clearBlocked(goal.id,record.runId!,'herdr');
    const settled=['idle','done'].includes(agent.state ?? '');
    if (goal.status==='cancelling') {
      const seq=this.sequence(agent);
      if (binding.cancel_ack && settled && binding.cancel_seq!==null && seq!==null && seq>binding.cancel_seq) {
        this.ledger.release(record.id,'已核对取消信号回执和其后当前 pane 的停止代次');
        return this.protocol.confirmCancellation(goal.id,record.runId!);
      }
      return goal;
    }
    // pane 阻塞时 run 仍活着，不能按“已处置”释放绑定；否则取消和恢复会失去归属证据。
    if (settled && !(goal.status==='blocked' && goal.blockOrigin==='herdr') && ['accepted','delivered','blocked','rework','cancelled','abandoned'].includes(goal.status)) {
      this.ledger.release(record.id,'当前 run 的结果已核对并处置，Agent 当前轮已 idle/done；不代表常驻进程退出');
      // 仅释放已核对的旧委派；返工由主 Agent 读取意见后显式登记新 run。
    }
    return goal;
  }
  async cancel(goalId: string): Promise<DeliveryGoal> {
    const binding=this.binding(goalId);if(!binding) throw Error('未登记的 Herdr 委派');
    this.requireAgentControl(goalId);
    // 取消协议不接受 blocked；pane 阻塞的取消先回到 running，再走原有取消与停止核对。
    const current=this.protocol.getGoal(goalId);
    if(current.status==='blocked'&&current.blockOrigin==='herdr'&&current.activeRunId)
      this.protocol.clearBlocked(goalId,current.activeRunId,'herdr');
    const goal=this.protocol.requestCancellation(goalId);
    if (binding.cancel_intent) return goal; // unknown control response is never automatically replayed
    const agent=await this.herdr.getAgent(binding.pane_id);
    if (!binding.session_json || agent.paneId!==binding.pane_id || this.session(agent)!==binding.session_json) throw Error('Herdr 当前会话归属无法证明；未发送取消信号');
    const seq=this.sequence(agent);
    const claim=this.db.prepare('UPDATE herdr_goal_bindings SET cancel_intent=1,cancel_seq=? WHERE goal_id=? AND cancel_intent=0').run(seq,goalId);
    if (!claim.changes) return goal;
    await this.herdr.cancel(binding.pane_id,{paneId:binding.pane_id,agentSession:JSON.parse(binding.session_json)});
    this.db.prepare('UPDATE herdr_goal_bindings SET cancel_ack=1 WHERE goal_id=?').run(goalId);
    return goal;
  }
  private sequence(agent: HerdrAgent): number | null {
    const value=(agent.raw as {state_change_seq?:unknown}).state_change_seq;
    return typeof value==='number' && Number.isSafeInteger(value)?value:null;
  }
  private session(agent: HerdrAgent): string | null {
    const value=(agent.raw as {agent_session?:{value?:unknown}}).agent_session;
    return value && typeof value.value==='string' && value.value.trim()?JSON.stringify(value):null;
  }
  private criteria(input: HerdrGoalInput): AcceptanceCriterion[] {
    const items=input.criteria ?? [{text:input.acceptance?.trim() || '报告需有可核查的结论与依据，实际满足本任务要求'}];
    return items.map((c,i)=>({id:c.id ?? `item-${i+1}`,text:c.text.trim(),
      method:c.method?.trim() || '实际读取报告和依据，逐项核对任务说明；不使用助手自述作为验收结果',required:c.required!==false}));
  }
}
