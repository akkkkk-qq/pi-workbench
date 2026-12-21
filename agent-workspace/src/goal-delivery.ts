import { basename } from 'node:path';
import { DeliveryNotSentError, DeliveryOutcomeUnknownError, checkDeliveryArtifacts, deliveryTarget } from './delivery-contract.mjs';
import type { ArtifactEvidence, DeliveryProtocol } from './delivery-protocol.ts';
import { deliveryFailureState, type GoalEvents } from './goal-events.ts';
import { PagePublications, pageDestination, type PagePublication, type RecordPagePublication } from './page-publication.ts';
import { sendVerifiedTelegramDocument, sendVerifiedTelegramPage } from './telegram-document-delivery.ts';

/** 只替换外部传输；目标、产物、页面发布记录和消息回执仍走同一协议。 */
export interface GoalDeliveryTransport {
  agentDir: string;
  publicationDb: string;
  fetch: typeof fetch;
  sendText(text: string): Promise<
    | { ok: true; value: { target: unknown; messageIds: readonly (number | string)[] } }
    | { ok: false; reason: string; message: string; partial?: unknown }
  >;
}

export interface GoalDeliveryDeps {
  delivery: DeliveryProtocol;
  goalEvents: GoalEvents;
  transport: GoalDeliveryTransport;
  /** 投递时动态读取页面发布上报账本；Webhook 可能晚于依赖对象初始化。 */
  recordPublication?: () => RecordPagePublication | undefined;
  /** 可选时钟注入（默认 Date.now），用于稳定复现租约到期等时序边界测试。 */
  now?: () => number;
}

type VerifiedPage = { publication: PagePublication; artifact: ArtifactEvidence };

/**
 * 文本通道在发起网络发送前即可明确拦截的原因白名单。
 *
 * 对应 `@llblab/pi-telegram` 的发送前校验分支：
 * - `target-unavailable` / `target-unauthorized` / `invalid-view` 仅在进入传输队列前返回；
 * - `runtime-unavailable` 仅在明确提示当前会话尚未绑定运行时时才可证明未发网
 *   （generation 失活分支同样返回 `runtime-unavailable`，但可能在 `sendMessage` 之后触发，
 *   因此不能按未发出处理，必须保守归为 `unknown`）。
 */
const PROVEN_PRE_SEND_TEXT_REASONS = new Set(['target-unavailable', 'target-unauthorized', 'invalid-view']);
const UNBOUND_RUNTIME_MESSAGE = 'Telegram delivery runtime is unavailable in this Pi session.';

/**
 * 将发网前阶段抛出的异常归类为可证明未发出的 `DeliveryNotSentError`。
 *
 * 注意：仅限尚未发起任何外部传输的前置检查阶段调用；发网后及 `confirmDelivery()`
 * 阶段严禁调用此函数，否则发网后入库失败会被误标为可重试并引发重复投递。
 */
function asPreSendNotSentError(error: unknown, code = 'pre_send_check'): DeliveryNotSentError {
  if (error instanceof DeliveryNotSentError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new DeliveryNotSentError(message, code);
}

/**
 * 将发网后确认阶段抛出的任何异常统一收口为 `DeliveryOutcomeUnknownError`。
 *
 * 即使未来内部确认逻辑意外抛出 `DeliveryNotSentError`，只要已经收到有效 Telegram 回执，
 * 阶段防线仍强制落为 `unknown`，避免误开放重试导致重复投递。
 */
function asPostSendUnknownError(error: unknown): DeliveryOutcomeUnknownError {
  if (error instanceof DeliveryOutcomeUnknownError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new DeliveryOutcomeUnknownError(message);
}

/** 将文本投递桥接返回的失败结果归类为明确未发出（failed）或结果未知（unknown）。 */
function classifyTextDeliveryFailure(result: { ok: false; reason: string; message: string; partial?: unknown }): Error {
  const detail = `${result.reason}: ${result.message}`;
  // 只要存在 partial，说明已有部分分片发出，绝不能按未发送重试。
  if (result.partial !== undefined) {
    return new DeliveryOutcomeUnknownError(detail);
  }
  if (
    PROVEN_PRE_SEND_TEXT_REASONS.has(result.reason) ||
    (result.reason === 'runtime-unavailable' && result.message === UNBOUND_RUNTIME_MESSAGE)
  ) {
    return new DeliveryNotSentError(detail, result.reason);
  }
  return new DeliveryOutcomeUnknownError(detail);
}

type PreparedDelivery =
  | { kind: 'page'; title: string; page: VerifiedPage }
  | { kind: 'document'; title: string; fileArtifact: ArtifactEvidence }
  | { kind: 'text'; summaryText: string };

export async function deliverGoal(
  { delivery, goalEvents: events, transport, recordPublication, now }: GoalDeliveryDeps, goalId: string, automatic = false,
): Promise<string> {
  const clock = now ?? Date.now;
  const current = delivery.getGoal(goalId);
  if (current.status === 'delivered') return `目标 ${goalId} 已经送达，无需重复发送。`;
  if (current.status !== 'accepted' || !current.activeRunId) throw Error('目标尚未验收通过');
  if (automatic && delivery.scheduleForGoal(goalId)?.notification === 'failure_only') return '定时检查已验收，按设置静默保留证据；未标记 Telegram 已送达。';

  // 先登记 Telegram 投递槽位并检查门禁，但此时绝不把 outbox 提前推进到 sending：
  // - 页面预检/发布期间尚未发 Telegram，若进程在 PUT 在途崩溃，重启后 outbox 仍为 pending，
  //   可继续进入 PagePublications.ensure 做只读 GET 对账，而不被 Telegram sending 租约过期锁死成 unknown；
  // - 明确捕获的预检/初始化/发布失败通过 failPendingDelivery 持久化为 failed，阻止自动重跑且允许人工 /delivergoal 补发。
  const runId = current.activeRunId;
  const id = events.enqueue(goalId, runId, 'accepted', 'delivery');
  if (!automatic) events.retryKnownUnsentDelivery(id);
  if (!events.isDeliveryRunnable(id, clock())) {
    return '交付已被领取、已发送或回执未知，请核查状态；不会重复发送。';
  }

  // 阶段一 A：页面预检与发布（仅涉及页面发布账本，未触达 Telegram）。
  let page: VerifiedPage | undefined;
  if (current.pageDelivery) {
    let publisher: PagePublications | undefined;
    try {
      await delivery.assertArtifactsAsync(goalId);
      const artifact = delivery.getActiveRunEvidence(goalId).artifacts.find(a => basename(a.path) === current.deliveryFileName);
      if (!artifact) throw new DeliveryNotSentError('缺少已验收 HTML', 'page_artifact');
      const destination = pageDestination(transport.agentDir, current.pageDelivery);
      // PagePublications 初始化置于 try 内，确保数据库打开失败等前置异常归类为 failed 而非 unknown。
      publisher = new PagePublications(transport.publicationDb, transport.fetch, recordPublication?.());
      // 此处紧接上一行 assertArtifactsAsync，中间无异步网络等待，可跳过紧邻重复核验；
      // 页面上传与回读网络完成后，阶段一 B 仍会完整重新核验源码与产物。
      const publication = await publisher.ensure(delivery, current.id, runId, artifact,
        destination, !automatic, { skipArtifactCheck: true });
      page = { publication, artifact };
    } catch (error) {
      const notSent = asPreSendNotSentError(error, 'page_preflight');
      events.failPendingDelivery(id, { error: String(notSent), sent: false });
      throw notSent;
    } finally {
      publisher?.close();
    }
  }

  // 阶段一 B：Telegram 发送前完整核验（页面上传回读完成后会在此重新核验源码与产物，避免跨网络漂移）。
  let prepared: PreparedDelivery;
  try {
    const goal = delivery.getGoal(goalId);
    if (goal.status === 'delivered') return `目标 ${goal.id} 已经送达，无需重复发送。`;
    if (goal.activeRunId !== runId || goal.status !== 'accepted') {
      events.supersedePendingDelivery(id);
      return '目标已变化，取消旧交付。';
    }
    await delivery.assertArtifactsAsync(goalId);
    const evidence = delivery.getActiveRunEvidence(goalId);
    const reviewLabel = '主 Agent 验收';
    if (goal.pageDelivery) {
      if (!page) throw new DeliveryNotSentError('页面尚未核对，不能发送链接', 'page_unverified');
      prepared = { kind: 'page', title: goal.title, page };
    } else if (goal.deliveryFileName) {
      const activeRunId = goal.activeRunId;
      if (!activeRunId) throw new DeliveryNotSentError('目标没有活动运行，无法投递交付文件', 'no_run');
      // 和执行、验收使用相同的文件约束；此处失败时尚未发起请求。
      const check = checkDeliveryArtifacts(deliveryTarget({ deliveryFileName: goal.deliveryFileName,
        workspace: delivery.getActiveRun(goalId).workspace ?? '', runId: activeRunId }), evidence.artifacts);
      if (!check.ok) throw new DeliveryNotSentError(`交付文件不满足交付约束（${check.code}）：${check.detail}`, check.code);
      const files = evidence.artifacts.filter(a => basename(a.path) === goal.deliveryFileName);
      prepared = { kind: 'document', title: goal.title, fileArtifact: files[0] };
    } else {
      const verification = goal.verification as { evidence?: string } | null;
      const summaryText = [
        `✅ 目标已完成并通过${reviewLabel}`,
        ``,
        `目标：${goal.title}`,
        `目标 ID：${goal.id}`,
        `执行摘要：${evidence.summary}`,
        ``,
        `产物：`,
        ...evidence.artifacts.map((artifact) => `- ${artifact.path}\n  SHA-256: ${artifact.sha256}`),
        ``,
        `验收证据：${verification?.evidence ?? '已通过'}`,
      ].join('\n');
      prepared = { kind: 'text', summaryText };
    }
  } catch (error) {
    const notSent = asPreSendNotSentError(error, 'pre_send_check');
    events.failPendingDelivery(id, { error: String(notSent), sent: false });
    throw notSent;
  }

  // 阶段二：紧邻实际发网前原子领取 Telegram 发送权（sending 租约仅覆盖真正的 Telegram 发送与确认）。
  const claim = events.claim(id, clock());
  if (!claim) return '交付已被领取、已发送或回执未知，请核查状态；不会重复发送。';
  const fresh = delivery.getGoal(goalId);
  if (fresh.status === 'delivered') {
    events.finish(claim, 'superseded', {}, clock());
    return `目标 ${fresh.id} 已经送达，无需重复发送。`;
  }
  if (fresh.activeRunId !== claim.runId || fresh.status !== 'accepted') {
    events.finish(claim, 'superseded', {}, clock());
    return '目标已变化，取消旧交付。';
  }

  // 阶段三：发起 Telegram 传输，收到有效回执后执行确认送达并收敛 outbox。
  let postSendPhase = false;
  try {
    const text = await transmitAndConfirm(delivery, goalId, transport, prepared, () => { postSendPhase = true; });
    // confirmDeliveryAsync 已将真实回执持久化到 delivery_goals（status='delivered'）；
    // 即使发网期间租约到期导致并发探测将 outbox 暂标为 unknown，凭同一 claim.token 收敛为 success 保持两账本一致。
    events.finishDelivered(claim, delivery.getGoal(goalId).delivery);
    return text;
  } catch (error) {
    // 一旦越过发网边界并收到有效回执，阶段防线无条件落 unknown，绝不因内部异常类型误开放重试。
    const finalError = postSendPhase ? asPostSendUnknownError(error) : error;
    const state = postSendPhase ? 'unknown' : deliveryFailureState(finalError);
    events.finish(claim, state, { error: String(finalError), ...(state === 'failed' ? { sent: false } : {}) }, clock());
    throw finalError;
  }
}

async function transmitAndConfirm(
  delivery: DeliveryProtocol,
  goalId: string,
  transport: GoalDeliveryTransport,
  prepared: PreparedDelivery,
  markPostSend: () => void,
): Promise<string> {
  const reviewLabel = '主 Agent 验收';

  // 收到有效 Telegram 回执后进入确认阶段：恢复完整源码与产物核验，并由阶段防线统一将确认异常
  // 收口为 DeliveryOutcomeUnknownError，防止源码漂移被记为 delivered，也防止异常类型误判导致重复投递。
  if (prepared.kind === 'page') {
    const receipt = await sendVerifiedTelegramPage(
      transport.agentDir,
      prepared.page.publication,
      prepared.page.artifact,
      prepared.title,
      transport.fetch,
    );
    markPostSend();
    try {
      await delivery.confirmDeliveryAsync(goalId, receipt);
    } catch (error) {
      throw asPostSendUnknownError(error);
    }
    return `报告链接已发送到 Telegram：${receipt.pageUrl}；消息 ID：${receipt.messageId}`;
  }
  if (prepared.kind === 'document') {
    const receipt = await sendVerifiedTelegramDocument(
      transport.agentDir,
      prepared.fileArtifact,
      `✅ ${prepared.title}\n目标 ${goalId}\n${reviewLabel}通过；完整报告见附件。`,
      transport.fetch,
    );
    markPostSend();
    try {
      const delivered = await delivery.confirmDeliveryAsync(goalId, receipt);
      return `目标 ${delivered.id} 的文件 ${receipt.fileName} 已发送到 Telegram，消息 ID：${receipt.messageId}`;
    } catch (error) {
      throw asPostSendUnknownError(error);
    }
  }
  const sent = await transport.sendText(prepared.summaryText);
  if (!sent.ok) throw classifyTextDeliveryFailure(sent);
  if (sent.value.messageIds.length === 0) {
    throw new DeliveryOutcomeUnknownError('Telegram 未返回 message ID，不能确认送达');
  }
  markPostSend();
  try {
    const delivered = await delivery.confirmDeliveryAsync(goalId, {
      channel: 'telegram',
      target: JSON.stringify(sent.value.target),
      messageId: sent.value.messageIds.join(','),
    });
    return `目标 ${delivered.id} 已发送到 Telegram，并记录消息 ID：${sent.value.messageIds.join(', ')}`;
  } catch (error) {
    throw asPostSendUnknownError(error);
  }
}
