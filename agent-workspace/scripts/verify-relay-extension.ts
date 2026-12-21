/** Isolated verification entry: load explicitly with --no-extensions -e, never with Telegram. */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HerdrClient } from '../src/herdr.ts';
import { DelegationLedger, readResult, resultHash, verifyArtifacts } from '../src/delegation.ts';
import { delegateAsync, observeDelegation } from '../src/coordinator.ts';
import { RelayInbox } from '../src/relay-inbox.ts';
import { registerRelay } from '../src/relay.ts';
import { executeReviewReport } from '../src/relay-actions.ts';

export default function verifyRelay(pi: ExtensionAPI) {
  const root = process.env.WORK_PI_RELAY_VERIFY_ROOT;
  if (!root || !isAbsolute(root)) throw Error('Dedicated absolute WORK_PI_RELAY_VERIFY_ROOT required');
  mkdirSync(root, {recursive: true});
  const db = join(root, 'loop.db'), ledger = new DelegationLedger(db), inbox = new RelayInbox(db);
  const herdr = new HerdrClient();
  const log = (stage: string, value: unknown = {}) => appendFileSync(join(root, 'evidence.jsonl'), JSON.stringify({at: new Date().toISOString(), stage, value}) + '\n');
  const valid = (event: import('../src/relay-inbox.ts').RelayEvent) => {
    try {
      const d = ledger.get(event.subject);
      if (d.submitState === 'resolved' || d.submitState === 'rejected' || d.runId !== event.runId || !d.resultPath) return false;
      const r = readResult(d.resultPath);
      return r.delegationId === d.id && r.runId === d.runId && event.revision === `v${r.resultVersion}:${resultHash(r)}` && !verifyArtifacts([...r.artifacts, ...r.sources]).length;
    } catch { return false; }
  };
  const execute = (id: string) => {
    const result = executeReviewReport(inbox, ledger, join(root, 'reviews'), id, valid);
    log('action-completed', result); return result;
  };
  const relay = registerRelay({ pi, inbox, generation: randomUUID(), isStillValid: valid, intervalMs: 1000,
    executeAction: execute, onLog: message => log('relay', message),
    render: event => {
      const d = ledger.get(event.subject);
      return `后台助手结果事件 ${event.id}。请用 read 实际读取 ${JSON.stringify(d.resultPath)} 以及报告引用的文件，核对结论。` +
        `随后 task_action_register(event_id=${JSON.stringify(event.id)},kind="review-report",payload={summary:"你的复核结论",evidence:"实际检查依据"})。` +
        `此动作会实际写入本地报告。最后 task_event_finish(event_id=${JSON.stringify(event.id)},disposition="action",action_id=返回的动作ID,evidence="实际证据",summary="复核结束")。` +
        `不得登记 deliver，不得发外部消息。`;
    } });
  pi.registerTool({name: 'herdr_delegate_async', label: 'Isolated delegate', description: 'Delegate to the dedicated verification helper and return without waiting.',
    parameters: Type.Object({target: Type.String(), prompt: Type.String(), acceptance: Type.String()}),
    async execute(_id, args) {
      if (args.target !== process.env.WORK_PI_RELAY_VERIFY_HELPER) throw Error('Only the dedicated helper is allowed');
      const d = await delegateAsync(herdr, ledger, args);
      log('delegated', d);
      return {content: [{type: 'text', text: JSON.stringify(d)}], details: d};
    } });
  let timer: NodeJS.Timeout | undefined, busy = false;
  pi.on('session_start', (_e, ctx) => {
    relay.poller.attach({isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages(), sessionId: () => ctx.sessionManager.getSessionId()});
    timer = setInterval(async () => {
      if (busy) return; busy = true;
      try {
        for (const d of ledger.unresolved()) {
          const result = await observeDelegation(herdr, ledger, inbox, d.id);
          if (result.kind === 'result') log('result-observed', result);
        }
        for (const action of inbox.registeredActions()) if (action.kind === 'review-report') execute(action.actionId);
      } catch (e) { log('observe-error', String(e)); } finally { busy = false; }
    }, 1000); timer.unref();
  });
  pi.on('input', () => relay.poller.noteUserInput());
  pi.on('agent_start', () => log('agent_start'));
  pi.on('agent_settled', () => log('agent_settled'));
  pi.on('tool_execution_end', e => log('tool_end', {name: e.toolName, isError: e.isError}));
  pi.on('session_shutdown', () => { if (timer) clearInterval(timer); relay.poller.detach(); /* process exit closes stores after in-flight observation */ });
}
