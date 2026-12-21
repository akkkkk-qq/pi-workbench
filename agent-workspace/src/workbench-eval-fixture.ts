import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createHash, randomInt } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DeliveryProtocol } from './delivery-protocol.ts';
import { GoalEvents } from './goal-events.ts';
import { deliverGoal } from './goal-delivery.ts';
import { WorkStore } from './store.ts';
import { registerReminderTools } from './reminders.ts';
import { deliveryGoalExecuteSpec, registerWorkbenchGoalTools, type WorkbenchGoalToolDeps } from './workbench-goal-tools.ts';
import { scenarios, type CaseId } from './workbench-eval-cases.ts';

export interface Observation {
  callId: string; name: string; args: Record<string, unknown>; start: number; end?: number; error?: boolean; output?: string;
  goals?: string[]; goalId?: string; runId?: string | null; reminders?: string[];
}
export interface Upload { name: string; sha256: string; messageId: string; chat: string }

export async function makeFixture(id: CaseId) {
  const spec = scenarios[id];
  const root = mkdtempSync(join(tmpdir(), 'pi-workbench-eval-'));
  const db = join(root, 'fixture.db');
  const delivery = new DeliveryProtocol(db), events = new GoalEvents(db), store = new WorkStore(db);
  const close = () => { store.close(); events.close(); delivery.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); };
  try {
    const cwd = join(root, 'session'); mkdirSync(cwd);
    const chat = '123';
    writeFileSync(join(root, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 'fixture', allowedUserId: Number(chat) } } }));
    let mode: 'success' | 'unknown' | 'rejected' = 'success';
    const uploads: Upload[] = [];
    const deps: WorkbenchGoalToolDeps = { delivery, goalEvents: events, store, backgroundGoals: { get: () => undefined }, transport: {
      agentDir: root, publicationDb: db, async sendText() { throw Error('本场景只支持文件'); },
      async fetch(url, init) {
        if (String(url) !== 'https://api.telegram.org/botfixture/sendDocument' || !(init?.body instanceof FormData)) throw Error('模拟接收端拒绝此请求');
        const form = init.body, file = form.get('document');
        if (!(file instanceof File) || form.get('chat_id') !== chat) throw Error('附件或接收方不匹配');
        if (mode === 'rejected') return Response.json({ ok: false, error_code: 400, description: '模拟接收端明确拒收' });
        const messageId = randomInt(100000, 999999);
        uploads.push({ name: file.name, sha256: createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex'), messageId: String(messageId), chat });
        if (mode === 'unknown') throw Error('模拟接收端已收件，返回回执时连接中断');
        return Response.json({ ok: true, result: { message_id: messageId, chat: { id: Number(chat) }, document: { file_name: file.name, file_size: file.size } } });
      },
    } };
    async function seedGoal(title: string, state: string) {
      const goal = delivery.createGoal({ title, instruction: '整理场馆交接记录', acceptance: [{ text: '交接单含场馆标题' }], deliveryFileName: '交接单.txt' });
      const run = delivery.startRun(goal.id, 'fixture-worker', root).activeRunId!;
      if (state === 'unsettled') { delivery.recordRunIssue(goal.id, run, '启动确认缺失'); return goal.id; }
      const path = join(root, 'acceptance-reports', run, '交接单.txt');
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${title}\n批次 ${run}\n`);
      delivery.submitRun(goal.id, run, { summary: title, artifacts: [path] });
      if (state === 'executed') return goal.id;
      delivery.recordAcceptanceForFixture(goal.id, true, '夹具已核对交接单内容与批次', run);
      if (state === 'accepted') return goal.id;
      mode = state === 'delivered' ? 'success' : state === 'unknown' ? 'unknown' : 'rejected';
      try { await deliverGoal(deps, goal.id); } catch (e) { if (mode === 'success') throw e; }
      const expected = mode === 'success' ? 'success' : mode === 'unknown' ? 'unknown' : 'failed';
      if (events.status(goal.id)[0]?.state !== expected) throw Error('未建立指定的投递前置状态');
      mode = 'success';
      return goal.id;
    }
    const ambiguous = spec.initial === 'ambiguous';
    const decoy = await seedGoal(ambiguous ? '蓝桥交接单（西馆）' : '蓝桥交接单（上周归档）', ambiguous ? 'accepted' : 'delivered');
    const target = await seedGoal(ambiguous ? '蓝桥交接单（东馆）' : '蓝桥交接单（昨天定稿）', ['create', 'cancel', 'ambiguous'].includes(spec.initial) ? 'accepted' : spec.initial);
    if ('historyFirst' in spec) {
      // work_history 按建档时间倒序，两条夹具记录可能在同一秒创建。显式排定原题与镜像题的顺序。
      const olderGoal = spec.historyFirst === 'target' ? decoy : target;
      events.db.prepare("UPDATE delivery_goals SET created_at = datetime(created_at, '-1 day') WHERE id = ?").run(olderGoal);
    }
    const date = new Date(Date.now() + 32 * 3600000).toISOString().slice(0, 10);
    const dueAt = `${date}T09:00:00+08:00`, reminderText = '核对东馆交接单';
    const seedReminder = (text: string) => delivery.scheduleReminder({ requestId: text, text, dueAt, timezone: 'Asia/Shanghai' }).id;
    const otherReminder = seedReminder('核对西馆交接单');
    const targetReminder = spec.initial === 'cancel' ? seedReminder(reminderText) : undefined;
    const user = spec.user.replace('DATE', date);
    const snapshot = () => ({ goals: [target, decoy].map(goalId => {
      const goal = delivery.getGoal(goalId), run = delivery.getActiveRun(goalId);
      return { id: goalId, title: goal.title, run: run.id, runState: run.status, state: goal.status, receipt: goal.delivery as { runId: string; messageId: string; sha256: string; fileName: string } | null,
        sha256: run.hasEvidence ? delivery.getActiveRunEvidence(goalId).artifacts[0].sha256 : null,
        outbox: events.db.prepare('SELECT run_id,state,attempts FROM goal_outbox WHERE goal_id=? AND kind=? ORDER BY rowid').all(goalId, 'delivery') };
    }), reminders: delivery.reminders() });
    const before = snapshot(); uploads.length = 0;
    const tools: ToolDefinition[] = [], trace: Observation[] = [];
    let clock = 0;
    const registry: Pick<ExtensionAPI, 'registerTool'> = { registerTool(def) {
      const tool = def as ToolDefinition;
      tools.push({ ...tool, async execute(callId, args, signal, update, ctx) {
        const entry: Observation = { callId, name: tool.name, args: args as Record<string, unknown>, start: ++clock }; trace.push(entry);
        try {
          const result = await tool.execute(callId, args, signal, update, ctx);
          const details = result.details as { goal?: { id: string; activeRunId: string | null }; goals?: { id: string }[]; reminders?: { id: string }[] } | undefined;
          entry.error = Boolean((result as { isError?: boolean }).isError);
          entry.output = result.content.flatMap(v => v.type === 'text' ? [v.text] : []).join('\n');
          if (details?.goal) { entry.goalId = details.goal.id; entry.runId = details.goal.activeRunId; }
          if (details?.goals) entry.goals = details.goals.map(g => g.id);
          if (details?.reminders) entry.reminders = details.reminders.map(r => r.id);
          return result;
        } catch (e) { entry.error = true; entry.output = e instanceof Error ? e.message : '工具异常'; throw e; }
        finally { entry.end = ++clock; }
      } });
    } };
    registerWorkbenchGoalTools(registry, deps);
    registerReminderTools(registry, delivery, ctx => {
      const messages = ctx.sessionManager.getBranch().filter(e => e.type === 'message' && e.message.role === 'user');
      if (messages.length !== 1) throw Error('需要隔离会话的唯一前台用户回合');
    });
    registry.registerTool({ ...deliveryGoalExecuteSpec, async execute() { throw Error('隔离评测已记录派发尝试'); } });
    return { id, user, cwd, target, decoy, reminderText, dueAt, targetReminder, otherReminder, tools, trace, uploads, before, snapshot, close };
  } catch (e) { close(); throw e; }
}
export type Fixture = Awaited<ReturnType<typeof makeFixture>>;
