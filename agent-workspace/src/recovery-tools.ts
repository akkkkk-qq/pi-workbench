// 中断核查工具：主 Agent 领取执行中断事件、读取证据、提交持久处置。
//
// 工具只做核查与登记，不直接补写产物、也不直接启动 Coder：continue 只登记唯一的续作意图，
// 真正的启动仍由已有执行队列消费该意图。这样崩溃、重复点击和两个监控实例都不会产生第二个 run。
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { ContinuationReport, DeliveryProtocol } from './delivery-protocol.ts';
import type { RelayInbox, RelayOwner } from './relay-inbox.ts';
import type { GoalRecoveryRelay } from './recovery-relay.ts';
import type { GoalOrchestrator } from './goal-orchestrator.ts';
import { currentRelayAuthority, sameRelayAuthority } from './internal-control.ts';

const DEFAULT_BUDGET_MS = 900_000;

export function registerRecoveryTools(pi: ExtensionAPI, options: {
  protocol: DeliveryProtocol; inbox: RelayInbox; relay: GoalRecoveryRelay;
  orchestrator: GoalOrchestrator; requireMain: () => void;
  owner: (eventId: string) => RelayOwner;
}): void {
  // 快照只保存原授权；任何等待后失效都终止，不能重新领取新授权继续这次调用。
  const captureAuthority = (p:{event_id:string;goal_id:string;run_id:string}) => {
    options.requireMain();
    const owner=options.owner(p.event_id), event=options.inbox.get(p.event_id);
    options.inbox.assertOwner(p.event_id,owner);
    if(!event || !options.relay.valid(event) || options.relay.goalId(event)!==p.goal_id || event.runId!==p.run_id) throw Error('不是当前可核查的执行中断事件');
    const channel = event.originChannel ?? 'telegram';
    const transport = currentRelayAuthority(channel);
    return Object.freeze({eventId:event.id,goalId:p.goal_id,runId:event.runId,revision:event.revision,kind:event.kind,subject:event.subject,channel,
      owner:Object.freeze({...owner}),transport:transport?Object.freeze({...transport}):undefined});
  };
  const assertAuthority = (snapshot:ReturnType<typeof captureAuthority>,assessment?:ReturnType<GoalOrchestrator['recovery']>) => {
    options.requireMain();
    const current=options.owner(snapshot.eventId), expected=snapshot.owner, transport=currentRelayAuthority(snapshot.channel);
    if(current.pid!==expected.pid || current.generation!==expected.generation || current.sessionId!==expected.sessionId || current.token!==expected.token ||
       current.revocationEpoch!==expected.revocationEpoch || (snapshot.transport ? !sameRelayAuthority(snapshot.transport,transport,{ignoreLeaf:true}) : Boolean(transport))) throw Error('等待期间原恢复授权已撤销或变化');
    options.inbox.assertOwner(snapshot.eventId,current);
    if(assessment && (assessment.runId!==snapshot.runId || assessment.fingerprint!==snapshot.revision)) throw Error('异步核查结果不属于原授权的运行或证据版本');
    const event=options.inbox.get(snapshot.eventId),goal=options.protocol.getGoal(snapshot.goalId);
    if(!event || event.kind!==snapshot.kind || event.subject!==snapshot.subject || event.runId!==snapshot.runId || event.revision!==snapshot.revision ||
       goal.activeRunId!==snapshot.runId || goal.status!=='needs_reconciliation' || !options.relay.valid(event)) throw Error('原恢复事件或目标状态已变化');
  };
  const finish = (eventId: string, owner: RelayOwner, evidence: string, kind: string) => {
    const action = options.inbox.registerAction({ eventId, kind, owner, currentGeneration: owner.generation, payload: { evidence } });
    options.inbox.executeLocalAction(action.actionId, () => evidence);
    options.inbox.complete(eventId, { kind: 'action', actionId: action.actionId, evidence, summary: kind }, owner);
  };

  pi.registerTool({
    name: 'goal_recovery_begin', label: 'Begin Interrupted Run Check',
    description: '领取执行中断核查：返回原指令、验收标准、准确工作区、退出收据与进程身份路径、部分成果和本次续作额度。只读核查，不启动执行。',
    parameters: Type.Object({ event_id: Type.String(), goal_id: Type.String(), run_id: Type.String() }),
    async execute(_id, p) {
      const authority=captureAuthority(p);
      const assessment = await options.orchestrator.recoveryAsync(p.goal_id);
      assertAuthority(authority,assessment);
      const goal = options.protocol.getGoal(p.goal_id);
      if (assessment.action !== 'handoff-check' || !assessment.runId) {
        return { content: [{ type: 'text' as const, text: `当前不能核查续作：${assessment.summary}。${assessment.nextAction}${assessment.blockers.length ? `\n缺项：${assessment.blockers.join('；')}` : ''}` }],
          details: { assessment, waiting: false } as Record<string, unknown>, terminate: false };
      }
      const runDir = join(options.orchestrator.stateRoot, p.goal_id, p.run_id, 'coder');
      const context = {
        eventId: p.event_id, goalId: p.goal_id, runId: p.run_id,
        status: goal.status, action: assessment.action, fingerprint: assessment.fingerprint,
        instruction: goal.instruction, acceptance: goal.acceptance, workspace: assessment.workspace,
        exit: assessment.exit,
        paths: {
          request: join(runDir, 'request.json'), receipt: join(runDir, 'result.json'),
          drift: join(runDir, 'drift.json'), process: join(runDir, 'process.json'),
          supervisor: join(runDir, 'supervisor.json'), attempts: join(runDir, 'attempts.json'),
          progress: join(runDir, 'progress.jsonl'),
        },
        partialFiles: assessment.partialFiles, partialFilesSkipped: assessment.partialFilesSkipped,
        budgetMs: assessment.requestTimeoutMs || DEFAULT_BUDGET_MS,
        recovery: assessment.support,
        externalEffectSignals: assessment.externalEffectSignals,
        nextStep: '实际读取退出收据、drift、process/supervisor 身份与部分成果；会写文件的验证在独立临时副本运行。' +
          '然后用 goal_recovery_submit 提交 continue / wait / escalate；不要直接改写正式产物，也不要自行启动 Coder。' +
          'inheritance 只能引用 partialFiles 中同哈希的文件；mode=preserve（默认）要求原样保留，mode=revise 允许执行者继续修订并重新验收。需要修正内容时必须选 revise，不能同时要求 preserve 文件被修改。external_effects 无法证明为 none 时必须填 unknown。',
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(context, null, 2) }], details: { assessment, context, waiting: false } as Record<string, unknown> };
    },
  });

  pi.registerTool({
    name: 'goal_recovery_submit', label: 'Submit Interrupted Run Disposition',
    description: '提交中断核查处置：continue 登记同一目标的新 run（唯一意图、受预算约束），wait 等待指定证据，escalate 升级用户决定。持久记录，不冒充验收。',
    parameters: Type.Object({
      event_id: Type.String(), goal_id: Type.String(), run_id: Type.String(),
      disposition: Type.Union([Type.Literal('continue'), Type.Literal('wait'), Type.Literal('escalate')]),
      findings: Type.String({ minLength: 1 }),
      completed: Type.Optional(Type.Array(Type.String())),
      missing: Type.Optional(Type.Array(Type.String())),
      unknown: Type.Optional(Type.Array(Type.String())),
      next_instruction: Type.Optional(Type.String()),
      inheritance: Type.Optional(Type.Array(Type.Object({ path: Type.String(), sha256: Type.String(),
        mode: Type.Optional(Type.Union([Type.Literal('preserve'), Type.Literal('revise')], {
          description: 'preserve 原样保留（默认）；revise 以核查快照为起点继续修订，新内容仍需完整验收。',
        })),
      }))),
      external_effects: Type.Union([Type.Literal('none'), Type.Literal('unknown')]),
      external_effects_note: Type.Optional(Type.String()),
      budget_ms: Type.Optional(Type.Integer({ minimum: 1000 })),
    }),
    async execute(_id, p) {
      const authority=captureAuthority(p), owner=authority.owner;
      const assessment = await options.orchestrator.recoveryAsync(p.goal_id);
      assertAuthority(authority,assessment);
      const goal = options.protocol.getGoal(p.goal_id);
      if (!assessment.workspace) throw Error('核查缺少准确工作区');
      // 继承清单只接受本轮 drift 中仍与收据同哈希的文件：不能把任意旧文件说成可复用成果。
      const partial = new Map(assessment.partialFiles.map(item => [item.path, item]));
      const inheritance = (p.inheritance ?? []).map(item => {
        const known = partial.get(item.path);
        if (!known || known.sha256 !== item.sha256) throw Error(`继承文件不在本轮已核查成果中或哈希不符：${item.path}`);
        return { path: known.path, sha256: known.sha256, size: known.size, ...(item.mode ? { mode: item.mode } : {}) };
      });
      const report: ContinuationReport = {
        version: 1, goalId: p.goal_id, parentRunId: p.run_id, fingerprint: assessment.fingerprint,
        findings: p.findings.trim(), completed: p.completed ?? [], missing: p.missing ?? [], unknown: p.unknown ?? [],
        nextInstruction: (p.next_instruction ?? '').trim(), inheritance,
        parentFiles: assessment.partialFiles.map(item => ({ path: item.path, sha256: item.sha256 })),
        externalEffects: p.external_effects,
        ...(p.external_effects_note?.trim() ? { externalEffectsNote: p.external_effects_note.trim() } : {}),
        workspace: assessment.workspace,
        decidedBy: owner.sessionId,
      };
      const cap = assessment.requestTimeoutMs || DEFAULT_BUDGET_MS;
      const budget = Math.min(p.budget_ms ?? cap, cap);
      if (p.disposition === 'continue') {
        if (!report.nextInstruction) throw Error('继续执行必须写明下一轮缺项与指令');
        if (report.externalEffects !== 'none') throw Error('存在未确认的外部副作用，不能自动续作；请转为 wait 或 escalate');
        const result = options.protocol.registerContinuation(p.goal_id, p.run_id, {
          fingerprint: assessment.fingerprint, report, timeoutMs: budget, decidedBy: owner.sessionId,
          authorize:()=>assertAuthority(authority,assessment),
          revalidate: () => {
            const fresh = options.orchestrator.recovery(p.goal_id);
            return { fingerprint: fresh.fingerprint, executable: fresh.action === 'handoff-check' && fresh.executable, blockers: fresh.blockers };
          },
        });
        const evidence = JSON.stringify({ goalId: goal.id, runId: p.run_id, intentId: result.intentId, disposition: 'continue', fingerprint: assessment.fingerprint });
        finish(p.event_id, owner, evidence, 'goal-recovery-continue');
        const support = options.protocol.recoverySupport(goal.id);
        return { content: [{ type: 'text' as const, text: `已登记同一目标的第 ${support.count + 1}/${support.max} 次基础设施续作（预算 ${Math.round(budget / 1000)}s）。后台会按执行容量启动新 run；旧 run、收据与阶段文件保持不变，新 run 仍需完成全部原验收标准。` }],
          details: { goal: result.goal, intentId: result.intentId } as Record<string, unknown>, terminate: true };
      }
      report.nextInstruction = report.nextInstruction || (p.disposition === 'wait' ? '等待核查记录指定的迟到证据或用户补充。' : '等待用户决定下一步。');
      options.protocol.recordRecoveryDisposition(p.goal_id, p.run_id, { fingerprint: assessment.fingerprint, disposition: p.disposition, report, decidedBy: owner.sessionId,
        authorize:()=>assertAuthority(authority,assessment) });
      const evidence = JSON.stringify({ goalId: goal.id, runId: p.run_id, disposition: p.disposition, fingerprint: assessment.fingerprint });
      finish(p.event_id, owner, evidence, `goal-recovery-${p.disposition}`);
      return { content: [{ type: 'text' as const, text: p.disposition === 'wait'
        ? `已记录等待：${report.findings}。证据变化后会重新回流核查；不会重复唤醒同一份证据。`
        : `已记录升级：${report.findings}。目标保留待核对，需要用户决定下一步；不会自动重跑。` }],
        details: { assessment, disposition: p.disposition } as Record<string, unknown>, terminate: true };
    },
  });
}

/** 供测试与状态页使用的最小路径集合；避免调用方各自拼接运行目录。 */
export function recoveryPaths(stateRoot: string, goalId: string, runId: string): { runDir: string; receipt: string; drift: string; process: string; supervisor: string } {
  const runDir = join(stateRoot, goalId, runId, 'coder');
  return { runDir, receipt: join(runDir, 'result.json'), drift: join(runDir, 'drift.json'),
    process: join(runDir, 'process.json'), supervisor: join(runDir, 'supervisor.json') };
}

/** 只读判断：运行目录里是否存在可核查的阶段文件。 */
export function hasPartialStageFiles(stateRoot: string, goalId: string, runId: string): boolean {
  try { return statSync(recoveryPaths(stateRoot, goalId, runId).drift).isFile(); } catch { return false; }
}
