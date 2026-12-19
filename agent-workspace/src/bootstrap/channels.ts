/**
 * 多渠道投递路由（Telegram + 飞书）与内嵌飞书桥接装配模块。
 */
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ChannelRouter, createTelegramChannelAdapter } from "../channel-router.ts";
import { deleteApprovalTimeoutMs } from "../delete-approval-bridge.ts";
import {
  createFeishuCardActionHandler,
  FeishuBridge,
  FeishuChannelAdapter,
  FeishuClient,
  FeishuDeleteApprovalManager,
  resolveFeishuConfig,
  shouldStartFeishuBridge,
  type ResolvedFeishuConfig,
} from "../feishu/index.ts";
import type { registerPiControl } from "../pi-control.ts";
import type { SimpleDispatchStore } from "../simple-dispatch-store.ts";
import {
  formatSimpleTasksList,
  simpleTaskStageLabel,
  type SimpleDispatcher,
} from "../simple-dispatch.ts";
import type { registerUserInteractionSurface } from "../user-interaction-surface.ts";
import { observeFeishuOwnership } from "../workbench-health.ts";
import type { BootstrapPaths, CleanupRegistrar, DiagnosticReporter, HealthSession } from "./types.ts";

export interface ChannelSetupResult {
  readonly feishuConfig: ResolvedFeishuConfig;
  readonly channelRouter: ChannelRouter;
  readonly feishuClient?: FeishuClient;
  setFeishuBridge(bridge: FeishuBridge | undefined): void;
}

/** 构造多渠道路由器（Telegram + 可选飞书适配器），并将飞书健康快照接入工作台健康上报。 */
export function setupChannelRouter(deps: {
  paths: BootstrapPaths;
  healthSession: HealthSession;
  report: DiagnosticReporter;
}): ChannelSetupResult {
  const { paths, healthSession, report } = deps;
  const feishuConfig = resolveFeishuConfig({
    workbenchConfigPath: paths.workbenchConfigPath,
    agentDir: paths.piDir,
  });
  const channelRouter = new ChannelRouter({ defaultChannel: feishuConfig.policy.defaultNotifyChannel });
  channelRouter.register(createTelegramChannelAdapter({ agentDir: paths.piDir }));

  let feishuBridge: FeishuBridge | undefined;
  let feishuClient: FeishuClient | undefined;
  if (feishuConfig.configured || feishuConfig.policy.mode === "embedded") {
    feishuClient = new FeishuClient({
      appId: feishuConfig.credentials.appId,
      appSecret: feishuConfig.credentials.appSecret,
      openBaseUrl: feishuConfig.openBaseUrl,
      cardMode: feishuConfig.policy.cardMode,
      threadMode: feishuConfig.policy.threadMode,
      topicGroupChatId: feishuConfig.topicGroupChatId,
      onWarn: (message) => report(message),
    });
    channelRouter.register(new FeishuChannelAdapter({
      client: feishuClient,
      defaultChatId: () => feishuBridge?.lastChatId ?? feishuConfig.topicGroupChatId,
      isConnected: () => (feishuBridge ? feishuBridge.isConnected : feishuConfig.configured),
    }));
  }

  healthSession.setFeishuHealth(() => {
    if (feishuBridge) return feishuBridge.healthSnapshot();
    return {
      configured: feishuConfig.configured,
      mode: feishuConfig.policy.mode,
      ownership: observeFeishuOwnership(healthSession.sessionId()),
      transport: "unverified",
    };
  });

  return {
    feishuConfig,
    channelRouter,
    feishuClient,
    setFeishuBridge(bridge) { feishuBridge = bridge; },
  };
}

/** 仅主实例且 feishu.mode === 'embedded' 时构造内嵌飞书桥接（真正启动推迟至 session_start 位于 registerRelay 之前）。 */
export function setupFeishuBridge(deps: {
  pi: ExtensionAPI;
  background: boolean;
  paths: BootstrapPaths;
  feishuConfig: ResolvedFeishuConfig;
  feishuClient?: FeishuClient;
  simpleStore: SimpleDispatchStore;
  getDispatcher: () => SimpleDispatcher | undefined;
  piControl: ReturnType<typeof registerPiControl>;
  interactionSurface?: ReturnType<typeof registerUserInteractionSurface>;
  getRelayPreempt: () => (() => void) | undefined;
  onCleanup: CleanupRegistrar;
  report: DiagnosticReporter;
}): { feishuBridge?: FeishuBridge; feishuDeleteApproval?: FeishuDeleteApprovalManager } {
  const {
    pi,
    background,
    paths,
    feishuConfig,
    feishuClient,
    simpleStore,
    getDispatcher,
    piControl,
    interactionSurface,
    getRelayPreempt,
    onCleanup,
    report,
  } = deps;
  if (!shouldStartFeishuBridge(background, feishuConfig) || !feishuClient) {
    return {};
  }
  const feishuDeleteApproval = new FeishuDeleteApprovalManager({
    client: feishuClient,
    timeoutMs: deleteApprovalTimeoutMs(),
    onLog: (message, error) => report(message, error),
  });
  onCleanup("feishu-delete-approval", () => feishuDeleteApproval.dispose());

  const feishuBridge = new FeishuBridge({
    pi,
    config: feishuConfig,
    client: feishuClient,
    inboxDir: join(paths.piDir, "feishu-agent", "inbox"),
    findTaskByOriginRoot: (channel, rootMessageId) => simpleStore.findByOriginRoot(channel, rootMessageId),
    formatWorkOverview: () => formatSimpleTasksList(simpleStore.listRecent(10)),
    submitPiControl: (kind, origin, sendReply) =>
      piControl.control.submitFromChannel(kind, origin, sendReply),
    handleCardAction: createFeishuCardActionHandler({
      client: feishuClient,
      getDispatcher,
      getTask: (id) => simpleStore.get(id),
      formatStageLabel: simpleTaskStageLabel,
      getDeleteApproval: () => feishuDeleteApproval,
      getInteractionSurface: () => interactionSurface,
      onLog: (message, error) => report(message, error),
    }),
    getPreemptForUserInput: getRelayPreempt,
    onLog: (message, error) => report(message, error),
  });
  onCleanup("feishu-bridge", () => feishuBridge.dispose());
  return { feishuBridge, feishuDeleteApproval };
}
