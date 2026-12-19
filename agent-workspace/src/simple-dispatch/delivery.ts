/**
 * 极简派活的验收与真实投递子域：
 * 负责新鲜产物防篡改复核、验收落盘、文件/HTML 页面上传回读校验、以及按任务来源原路投递与回执区分。
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AcceptCardPayload } from "../channel-router.ts";
import { DeliveryNotSentError, DeliveryOutcomeUnknownError } from "../delivery-contract.mjs";
import { samePath } from "../fs-paths.mjs";
import { mobileHtmlProblem } from "../mobile-report.mjs";
import { pageDestination, type PageDestination } from "../page-publication.ts";
import { r2UploadHeaders } from "../r2-page-upload.ts";
import { verifyFreshArtifactsIntegrity, type FreshArtifactsReport } from "../simple-dispatch-artifacts.ts";
import type { SimpleDispatchTask } from "../simple-dispatch-store.ts";
import { sendVerifiedTelegramDocument, sendVerifiedTelegramPage } from "../telegram-document-delivery.ts";
import { clipText, parseFreshArtifacts, taskOrigin } from "./helpers.ts";
import type { FinishInput, FinishResult, SimpleDispatchContext } from "./types.ts";

function assertDeliverableMatchesFreshSnapshot(
  artifact: { path: string; sha256: string; size: number },
  freshReport?: FreshArtifactsReport,
): void {
  if (!freshReport) return;
  const matched = freshReport.artifacts.find((item) => samePath(item.path, artifact.path));
  if (matched && (matched.sha256 !== artifact.sha256 || matched.size !== artifact.size)) {
    throw new Error(`待投递文件 ${artifact.path} 哈希与本轮验收快照不一致，拒绝发送`);
  }
}

function resolveArtifactPath(task: SimpleDispatchTask, explicit?: string): string {
  const candidate = explicit?.trim() || (task.deliverFile ? join(task.cwd, task.deliverFile) : "");
  if (!candidate) throw new Error("请提供 artifact_path 指定要投递的产物路径");
  const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(task.cwd, candidate);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`找不到要投递的产物文件：${abs}`);
  }
  return abs;
}

function readArtifact(absPath: string): { path: string; sha256: string; size: number; modifiedAt: string } {
  const data = readFileSync(absPath);
  if (!data.length) throw new Error(`产物文件为空：${absPath}`);
  return {
    path: absPath,
    size: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
    modifiedAt: statSync(absPath).mtime.toISOString(),
  };
}

async function publishAndVerifyHtml(
  task: SimpleDispatchTask,
  artifact: { path: string; sha256: string; size: number },
  bytes: Buffer,
  dest: PageDestination,
  fetchFn: typeof fetch,
) {
  const key = `simple/${task.id}/${artifact.sha256}.html`;
  const viewBase = dest.viewBaseUrl.endsWith("/") ? dest.viewBaseUrl : `${dest.viewBaseUrl}/`;
  const uploadBase = dest.uploadBaseUrl.endsWith("/") ? dest.uploadBaseUrl : `${dest.uploadBaseUrl}/`;
  const url = new URL(key, viewBase).href;
  const uploadUrl = new URL(key, uploadBase).href;
  const headers: Record<string, string> = dest.transport === "r2" && dest.r2
    ? r2UploadHeaders(uploadUrl, artifact.sha256, dest.r2)
    : {
      "Content-Type": "text/html; charset=utf-8",
      "If-None-Match": "*",
      ...(dest.bearerToken ? { Authorization: `Bearer ${dest.bearerToken}` } : {}),
    };
  const putResp = await fetchFn(uploadUrl, {
    method: "PUT",
    headers,
    body: new Uint8Array(bytes),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!putResp.ok && ![409, 412].includes(putResp.status)) {
    throw new DeliveryNotSentError(`页面上传失败（HTTP ${putResp.status}）`, "page_upload");
  }
  const getResp = await fetchFn(url, {
    method: "GET",
    headers: dest.readBearerToken ? { Authorization: `Bearer ${dest.readBearerToken}` } : {},
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!getResp.ok) throw new DeliveryNotSentError(`页面回读核验失败（HTTP ${getResp.status}）`, "page_unverified");
  const fetched = Buffer.from(await getResp.arrayBuffer());
  const fetchedHash = createHash("sha256").update(fetched).digest("hex");
  if (fetched.length !== artifact.size || fetchedHash !== artifact.sha256) {
    throw new DeliveryNotSentError("线上页面内容哈希与本地已验收 HTML 不一致，未发送链接", "page_mismatch");
  }
  return {
    id: `${task.id}:${artifact.sha256}`,
    goal_id: task.id,
    run_id: task.activeRunId ?? String(task.round),
    sha256: artifact.sha256,
    size: artifact.size,
    destination: dest.destination,
    visibility: dest.visibility,
    object_key: key,
    url,
    upload_url: uploadUrl,
    state: "verified" as const,
    error: null,
    verification_id: randomUUID(),
  };
}

/** 执行主 Agent 验收落盘，并按交付模式与发起渠道原路真实投递、严格区分回执边界。 */
export async function acceptSimpleTask(
  ctx: SimpleDispatchContext,
  task: SimpleDispatchTask,
  input: FinishInput,
): Promise<FinishResult> {
  const summary = input.summary?.trim();
  const checks = input.checks?.trim();
  if (!summary) throw new Error("验收通过必须提供 summary（结论摘要）");
  if (!checks) throw new Error("验收通过必须提供 checks（说明你实际读了哪些文件或跑了哪些验证，不能空口放行）");

  if (task.status === "done" && task.deliveryState === "delivered") {
    return { task, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收并确认送达，无需重复操作` };
  }
  if (task.status === "done" && task.deliveryState === "unknown") {
    throw new Error(`任务 ${task.id} 上次投递回执未知（delivery_state=unknown），为防重复发送，请先核对聊天记录后再人工处理`);
  }

  const fetchFn = ctx.deps.fetch ?? globalThis.fetch;
  const now = ctx.now();

  // 0. 新鲜产物防篡改复核：未计算则先计算一次，已记录则核对当前磁盘 SHA-256 与快照一致
  let activeRun = ctx.store.activeRun(task.id);
  if (activeRun && !activeRun.freshArtifactsJson && activeRun.baselineJson) {
    ctx.computeAndSaveArtifacts(task, now);
    activeRun = ctx.store.activeRun(task.id);
  }
  const freshReport = parseFreshArtifacts(activeRun);
  if (freshReport && freshReport.artifacts.length > 0) {
    const integrity = verifyFreshArtifactsIntegrity(freshReport.artifacts);
    if (!integrity.ok) {
      throw new Error(
        `验收前复核发现新鲜产物已发生变化，拒绝沿用旧检查放行：${integrity.drifts.join("；")}。请先调用 task_finish(task_id="${task.id}", action="resume") 刷新快照并重新核验。`,
      );
    }
  }

  // 1. 验收落盘前先中止可能残留的 watcher，再写入验收通过（尚未声明已送达）
  ctx.cancelWatcher(task.id);
  let current = ctx.store.markAccepted(
    task.id,
    summary,
    checks,
    task.deliverMode === "text" ? "none" : "pending",
    now,
  );
  ctx.expireRelayEvents(task.id, "主 Agent 已完成验收");

  // 2. 按交付方式经 ChannelRouter 原路真实投递并严格区分回执状态
  const origin = taskOrigin(task);
  if (task.deliverMode === "file") {
    const artifactPath = resolveArtifactPath(task, input.artifactPath);
    const artifact = readArtifact(artifactPath);
    assertDeliverableMatchesFreshSnapshot(artifact, freshReport);
    try {
      const caption = `✅ ${task.title}\n${clipText(summary, 700)}`;
      const receipt = ctx.deps.channelRouter
        ? await ctx.deps.channelRouter.deliverFile(origin, artifact, caption, fetchFn)
        : await sendVerifiedTelegramDocument(ctx.deps.agentDir, artifact, caption, fetchFn);
      current = ctx.store.markDelivery(task.id, "delivered", receipt, undefined, ctx.now());
      const fileName = receipt.fileName ?? task.deliverFile ?? artifact.path;
      return {
        task: current,
        run: ctx.store.activeRun(task.id),
        message: `任务 ${task.id}（run=${current.activeRunId ?? "-"}）验收通过并已送达文件 \`${fileName}\`（sha256=${artifact.sha256.slice(0, 10)}，messageId=${receipt.messageId}）`,
      };
    } catch (error) {
      if (error instanceof DeliveryOutcomeUnknownError) {
        current = ctx.store.markDelivery(task.id, "unknown", null, error.message, ctx.now());
        return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收通过，但文件投递回执未知（未自动重发）：${error.message}` };
      }
      const msg = error instanceof Error ? error.message : String(error);
      current = ctx.store.markDelivery(task.id, "pending", null, msg, ctx.now());
      return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收通过，但文件尚未发出：${msg}` };
    }
  }

  if (task.deliverMode === "html-link") {
    const artifactPath = resolveArtifactPath(task, input.artifactPath);
    const artifact = readArtifact(artifactPath);
    assertDeliverableMatchesFreshSnapshot(artifact, freshReport);
    const bytes = readFileSync(artifact.path);
    const htmlIssue = mobileHtmlProblem(bytes);
    if (htmlIssue) {
      const msg = `HTML 页面不满足手机阅读检查：${htmlIssue}`;
      current = ctx.store.markDelivery(task.id, "pending", null, msg, ctx.now());
      return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收记录，但页面未发布：${msg}` };
    }
    try {
      const dest = pageDestination(ctx.deps.agentDir, {
        destination: task.deliverDestination || "reports",
        visibility: "public",
      });
      const publication = await publishAndVerifyHtml(task, artifact, bytes, dest, fetchFn);
      const receipt = ctx.deps.channelRouter
        ? await ctx.deps.channelRouter.deliverPage(origin, publication, artifact, task.title, fetchFn)
        : await sendVerifiedTelegramPage(ctx.deps.agentDir, publication, artifact, task.title, fetchFn);
      current = ctx.store.markDelivery(task.id, "delivered", receipt, undefined, ctx.now());
      return {
        task: current,
        run: ctx.store.activeRun(task.id),
        message: `任务 ${task.id}（run=${current.activeRunId ?? "-"}）验收通过，页面已发布核验并送达链接：${receipt.pageUrl ?? publication.url}（sha256=${artifact.sha256.slice(0, 10)}，messageId=${receipt.messageId}）`,
      };
    } catch (error) {
      if (error instanceof DeliveryOutcomeUnknownError) {
        current = ctx.store.markDelivery(task.id, "unknown", null, error.message, ctx.now());
        return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收通过，但链接发送回执未知（未自动重发）：${error.message}` };
      }
      const msg = error instanceof Error ? error.message : String(error);
      current = ctx.store.markDelivery(task.id, "pending", null, msg, ctx.now());
      return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收通过，但页面发布或链接发送未完成：${msg}` };
    }
  }

  // 3. 普通 text 交付：在后台内部回合或显式 notifyUser 时按任务来源原路投递（Telegram 文本 / 飞书绿色验收卡）
  const shouldNotify = input.notifyUser ?? Boolean(ctx.deps.isInternalTurn?.());
  if (shouldNotify && (ctx.deps.channelRouter || ctx.deps.notifyText)) {
    const branchLine = task.branchName ? `\n分支：${task.branchName}（${task.cwd}）` : "";
    const artifactLine = freshReport && freshReport.artifacts.length > 0
      ? `\n产物：${freshReport.artifacts.slice(0, 4).map((a) => `${a.relativePath}(${a.sha256.slice(0, 8)})`).join("、")}`
      : "";
    const text = `✅ ${task.title}（${task.id}）\n${summary}\n\n核验：${clipText(checks, 400)}${artifactLine}${branchLine}`;
    const acceptPayload: AcceptCardPayload = {
      taskId: task.id,
      title: task.title,
      summary,
      checks: checks.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean),
      worker: `${task.workerName} (${task.workerKind})`,
      ...(freshReport && freshReport.artifacts.length > 0
        ? { artifactName: freshReport.artifacts.slice(0, 4).map((a) => `${a.relativePath}(${a.sha256.slice(0, 8)})`).join("、") }
        : {}),
      ...(task.branchName ? { threadHint: `分支 ${task.branchName}` } : {}),
    };
    try {
      const res = ctx.deps.channelRouter
        ? await ctx.deps.channelRouter.deliverAcceptCard(origin, acceptPayload, text)
        : await ctx.deps.notifyText!(text);
      if (res?.messageId) {
        current = ctx.store.markDelivery(task.id, "delivered", res, undefined, ctx.now());
        return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收通过并通知用户（messageId=${res.messageId}）` };
      }
      current = ctx.store.markDelivery(task.id, "unknown", null, "文本通知未返回 messageId", ctx.now());
      return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收通过，但通知回执未确认` };
    } catch (error) {
      if (error instanceof DeliveryNotSentError) {
        current = ctx.store.markDelivery(task.id, "pending", null, error.message, ctx.now());
        return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收通过，但通知尚未发出：${error.message}` };
      }
      const msg = error instanceof Error ? error.message : String(error);
      current = ctx.store.markDelivery(task.id, "unknown", null, msg, ctx.now());
      return { task: current, run: ctx.store.activeRun(task.id), message: `任务 ${task.id} 已验收通过，但通知发送失败/未知：${msg}` };
    }
  }

  return {
    task: current,
    run: ctx.store.activeRun(task.id),
    message: `任务 ${task.id}（run=${current.activeRunId ?? "-"}）已验收通过（本地完成；请在回复中向用户汇报结果）`,
  };
}
