/**
 * Single-helper coordinator loop.
 *
 * The shape it implements is: main Pi delegates asynchronously and ends its turn → the helper
 * later publishes a result → a durable event is raised → the relay wakes the main Pi, which
 * reviews and either accepts, reworks, asks, or delivers. The main Pi is the coordinator; the
 * background only observes, recovers and delivers events — it never decides on its own.
 *
 * Two boundaries are load-bearing:
 *  - Submitting is not waiting. After `herdr.submit` returns, the delegation is `confirmed`; the
 *    outcome is discovered later from a result envelope, never inferred from the CLI call.
 *  - A worker's result is a claim plus evidence, not a verdict. It raises an event for review; it
 *    cannot write acceptance or completion. A helper that settled without a result produces an
 *    anomalous observation, never a success.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from 'node:url';
import type { HerdrClient } from "./herdr.ts";
import { classifySubmitError, readResult, resultHash, verifyArtifacts, type DelegationLedger, type DelegationRecord, type DelegationResult } from "./delegation.ts";
import type { RelayInbox } from "./relay-inbox.ts";
import { browserWorkerInstructions } from './browser-worker.ts';
import { WORKER_HANDOFF_RULES } from "./worker-handoff.ts";

export interface DelegateAsyncInput {
  readonly target: string;
  readonly prompt: string;
  readonly acceptance?: string;
  readonly resultPath?: string;
  readonly taskId?: number;
  readonly goalId?: string;
  readonly runId?: string;
  readonly actionId?: string;
  readonly timeoutMs?: number;
  /** Admission hook for the shared goal/run registry, before any external submission. */
  readonly onReserved?: (record: DelegationRecord) => void;
  readonly extraInstructions?: (record: DelegationRecord) => string;
  readonly expected?: {paneId: string; agentSession: unknown};
}

/**
 * Submits a delegation and returns with its identity, without waiting for the outcome.
 *
 * The pane is reserved *before* the CLI call, so two racing delegations cannot both target one
 * pane; and the submission state distinguishes a refusal (provably not sent) from a lost
 * response (possibly sent) — the latter is never resubmitted automatically.
 */
export async function delegateAsync(
  herdr: HerdrClient,
  ledger: DelegationLedger,
  input: DelegateAsyncInput,
): Promise<DelegationRecord> {
  const agent = await herdr.getAgent(input.target);
  if (!agent.paneId) throw Error('Herdr 未返回 pane 身份，不能登记受管委派');
  const record = ledger.begin({
    target: input.target,
    ...(agent.paneId ? { paneId: agent.paneId } : {}),
    ...(agent.name ? { agentName: agent.name } : {}),
    prompt: input.prompt,
    ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
    ...(input.resultPath === undefined ? {} : { resultPath: input.resultPath }),
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.actionId === undefined ? {} : { actionId: input.actionId }),
  });
  let submitting = false;
  try {
    input.onReserved?.(record);
    mkdirSync(dirname(record.resultPath!), { recursive: true });
    const publisher = fileURLToPath(new URL('../scripts/publish-delegation.mjs', import.meta.url));
    const prompt = `${input.prompt}\n\n验收要求：${input.acceptance ?? '提供可核查的结论与证据'}\n${input.extraInstructions?.(record) ?? ''}\n` +
      `本次委派身份 delegationId=${JSON.stringify(record.id)}, runId=${JSON.stringify(record.runId)}。\n` +
      `完成后写一个草稿 JSON，包含 summary、outcome(completed/no-change-required/negative-finding/blocked)、` +
      `artifacts(产物绝对路径数组)、sources(依据文件绝对路径数组)、checks([{name,passed,evidence}])、issues、decisionsRequired。\n` +
      `${WORKER_HANDOFF_RULES}\n必须至少提供一个报告或依据文件。然后使用 Node 发布器原子发布结果：\n` +
      `node ${JSON.stringify(publisher)} <草稿JSON绝对路径> ${JSON.stringify(record.resultPath)} ${JSON.stringify(record.id)} ${JSON.stringify(record.runId)}\n` +
      `发布后结束本次任务，不再修改本次结果或引用的文件。不要调用协调工具。`;
    // 先落盘完整任务，再直接传 argv；不经 shell 展开中文、引号和换行。
    const promptPath=join(dirname(record.resultPath!),`prompt-${record.id}.txt`);
    writeFileSync(promptPath,prompt+browserWorkerInstructions({task_id:record.id,run_id:record.runId??record.id}),{flag:'wx'});
    submitting = true;
    const submitted = await herdr.submit(record.paneId!,readFileSync(promptPath,'utf8'),input.timeoutMs??30_000,input.expected);
    return ledger.confirm(record.id, {
      ...(submitted.paneId ? { paneId: submitted.paneId } : {}),
      ...(submitted.agentName ? { agentName: submitted.agentName } : {}),
    });
  } catch (error) {
    if (!submitting) return ledger.markRejected(record.id,{stage:'preparing',code:'local-preparation-failed',message:String(error)});
    const classified = classifySubmitError(error);
    return classified.state === "rejected"
      ? ledger.markRejected(record.id, { stage: "submitting", message: classified.message, ...(classified.code ? { code: classified.code } : {}) })
      : ledger.markUnknown(record.id, { stage: "submitting", message: classified.message, ...(classified.code ? { code: classified.code } : {}) });
  }
}

export type ObserveOutcome =
  | { readonly kind: 'registered-goal'; readonly goalId: string; readonly runId: string }
  | { readonly kind: "working"; readonly agentState: string }
  | { readonly kind: "result"; readonly result: DelegationResult; readonly eventId: string; readonly revision: string }
  | { readonly kind: "done-without-result"; readonly agentState: string; readonly eventId: string }
  | { readonly kind: "gone"; readonly reason: string }
  | { readonly kind: "unknown"; readonly reason: string };

/**
 * Reads one delegation from the outside and raises at most one durable event.
 *
 * A `confirmed` or `unknown` submission is observed the same way — from the agent's state and
 * the result file on disk — so a lost submit response is reconciled rather than re-dispatched.
 * The event id is derived from the delegation, run and result version/hash, so observing twice
 * converges and a *new* result version is a genuinely new event.
 */
export async function observeDelegation(
  herdr: HerdrClient,
  ledger: DelegationLedger,
  inbox: RelayInbox,
  delegationId: string,
): Promise<ObserveOutcome> {
  const delegation = ledger.get(delegationId);
  const subject = delegation.id;
  const runId = delegation.runId ?? delegation.id;
  if (delegation.submitState === 'resolved' || delegation.submitState === 'rejected') return {kind: 'gone', reason: '委派已结束'};
  const registered = ledger.registeredGoal(delegationId);
  if (registered) return {kind:'registered-goal',goalId:registered,runId};

  if (delegation.resultPath && existsSync(delegation.resultPath)) {
    let result: DelegationResult;
    try {
      result = readResult(delegation.resultPath);
      if (result.delegationId !== delegation.id || result.runId !== runId) throw Error('结果身份不匹配');
      const failures = verifyArtifacts([...result.artifacts, ...result.sources]);
      if (failures.length) throw Error('结果引用的产物已经变化或缺失');
    } catch (error) {
      return { kind: "unknown", reason: error instanceof Error ? error.message : String(error) };
    }
    // Bind the event to this exact result version and content, so re-observing the same version
    // is idempotent and a changed artifact set becomes a distinct event to review.
    const revision = `v${result.resultVersion}:${resultHash(result)}`;
    const eventId = inbox.enqueue({ kind: "result", subject, runId, revision });
    return { kind: "result", result, eventId, revision };
  }

  let agentState: string;
  try {
    const agent = await herdr.getAgent(delegation.paneId ?? delegation.target);
    agentState = agent.state ?? "unknown";
  } catch (error) {
    return { kind: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }

  if (agentState === "done" || agentState === "idle") {
    // Settled without a result is not success: it is an anomaly the main Pi must see.
    const eventId = inbox.enqueue({
      kind: "attention",
      subject,
      runId,
      revision: `no-result:${agentState}`,
    });
    return { kind: "done-without-result", agentState, eventId };
  }
  if (agentState === "agent_not_found") return { kind: "gone", reason: "agent 已不存在" };
  return { kind: "working", agentState };
}

/** Where a delegation's result envelope lives: one directory per delegation, versions inside. */
export function resultDirectory(root: string, delegationId: string): string {
  return join(root, delegationId);
}
