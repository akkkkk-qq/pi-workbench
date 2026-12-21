/**
 * 极简派活子系统装配模块：初始化存储与协调器、绑定飞书派发/阻塞交互卡钩子、注册 5 工具与 /workbench 摘要。
 */
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sendTelegramView } from "@llblab/pi-telegram/delivery";
import type { ChannelRouter } from "../channel-router.ts";
import { buildBlockedCard, buildDispatchTaskCard, type FeishuClient } from "../feishu/index.ts";
import type { HerdrClient } from "../herdr.ts";
import { getActiveTurnOrigin, internalTurnActive } from "../internal-control.ts";
import type { RelayInbox } from "../relay-inbox.ts";
import type { SimpleDispatchPolicy } from "../simple-dispatch-policy.ts";
import { SimpleDispatchStore } from "../simple-dispatch-store.ts";
import {
  registerSimpleDispatchTools,
  SimpleDispatcher,
  simpleTaskStageLabel,
} from "../simple-dispatch.ts";
import type { BootstrapPaths, CleanupRegistrar, DiagnosticReporter, HealthSession } from "./types.ts";

/** 在 relayInbox 之后装配极简派活，确保反序清理时先停监控再关闭存储。 */
export function setupSimpleDispatch(deps: {
  pi: ExtensionAPI;
  background: boolean;
  paths: BootstrapPaths;
  herdr: HerdrClient;
  policy: SimpleDispatchPolicy;
  relayInbox: RelayInbox;
  channelRouter: ChannelRouter;
  feishuClient?: FeishuClient;
  healthSession: HealthSession;
  onCleanup: CleanupRegistrar;
  report: DiagnosticReporter;
}): { simpleStore: SimpleDispatchStore; simpleDispatcher: SimpleDispatcher } {
  const {
    pi,
    background,
    paths,
    herdr,
    policy,
    relayInbox,
    channelRouter,
    feishuClient,
    healthSession,
    onCleanup,
    report,
  } = deps;
  const simpleStore = new SimpleDispatchStore(paths.deliveryDbPath);
  const simpleDispatcher = new SimpleDispatcher({
    store: simpleStore,
    herdr,
    policy,
    stateRoot: join(paths.piDir, "simple-dispatch"),
    agentDir: paths.piDir,
    defaultCwd: () => process.cwd(),
    relayInbox: background ? relayInbox : undefined,
    channelRouter,
    getActiveTurnOrigin: () => getActiveTurnOrigin(healthSession.sessionId()),
    isInternalTurn: () => {
      const sid = healthSession.sessionId();
      return Boolean(sid && internalTurnActive(sid));
    },
    notifyText: async (text) => {
      const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "aggregate" } });
      if (!result.ok || !result.value.messageIds.length) return undefined;
      return { target: result.value.target, messageId: String(result.value.messageIds[0]) };
    },
    onTaskDispatched: async (task) => {
      if (task.originChannel !== "feishu" || !feishuClient?.configured) return;
      const target = task.originTarget;
      const chatId = target?.chatId !== undefined ? String(target.chatId).trim() : "";
      const rootMessageId = target?.rootMessageId?.trim();
      const threadId = target?.threadId !== undefined ? String(target.threadId).trim() : "";
      if (!chatId && !rootMessageId) return;
      const card = buildDispatchTaskCard({
        taskId: task.id,
        title: task.title,
        workerName: task.workerName,
        workerKind: task.workerKind,
        cwd: task.cwd,
        branchName: task.branchName,
        round: task.round,
      });
      const receipt = await feishuClient.sendCard(
        { ...(chatId ? { chatId } : {}), ...(rootMessageId ? { rootMessageId } : {}), ...(threadId ? { threadId } : {}) },
        card,
      );
      return { rootMessageId: receipt.messageId };
    },
    onTaskBlocked: async (task, snapshot, hint) => {
      if (task.originChannel !== "feishu" || !feishuClient?.configured) return false;
      const target = task.originTarget;
      const chatId = target?.chatId !== undefined ? String(target.chatId).trim() : "";
      const rootMessageId = target?.rootMessageId?.trim();
      const threadId = target?.threadId !== undefined ? String(target.threadId).trim() : "";
      if (!chatId && !rootMessageId) return false;
      const card = buildBlockedCard({
        taskId: task.id,
        title: task.title,
        workerName: task.workerName,
        snapshot,
        hint,
      });
      await feishuClient.sendCard(
        { ...(chatId ? { chatId } : {}), ...(rootMessageId ? { rootMessageId } : {}), ...(threadId ? { threadId } : {}) },
        card,
      );
      return true;
    },
    onLog: (message, error) => report(message, error),
  });
  onCleanup("simple-dispatch", async () => {
    await simpleDispatcher.dispose();
    simpleStore.close();
  });
  registerSimpleDispatchTools(pi, simpleDispatcher);
  return { simpleStore, simpleDispatcher };
}

/** 构造 /workbench 顶部极简派活任务概览文本；未启用或无记录时返回 undefined。 */
export function formatSimpleWorkbenchPrepend(
  policy: SimpleDispatchPolicy,
  dispatcher: SimpleDispatcher | undefined,
): string | undefined {
  if (!policy.enabled || !dispatcher) return undefined;
  const recent = dispatcher.store.listRecent(6);
  if (recent.length === 0) return undefined;
  const active = recent.filter((t) => dispatcher.store.isActiveStatus(t.status));
  const finished = recent.filter((t) => !dispatcher.store.isActiveStatus(t.status)).slice(0, 3);
  const lines = ["⚡ 派活任务（极简 Herdr）"];
  if (active.length) {
    lines.push(...active.map((t) => `· ${t.id} [${simpleTaskStageLabel(t)}] ${t.title} (${t.workerName})`));
  } else {
    lines.push("· 当前无进行中任务");
  }
  if (finished.length) {
    lines.push("最近结束：", ...finished.map((t) => `· ${t.id} [${simpleTaskStageLabel(t)}] ${t.title}`));
  }
  lines.push("常用：/task <ID> · /reply <ID> <内容> · /cancel <ID> · /agents");
  return lines.join("\n");
}
