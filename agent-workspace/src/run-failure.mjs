// Failure classification for one finite worker run.
//
// The delivery protocol must not blur three different things:
//   infrastructure — the environment or the model gateway failed (429, timeout, network, preflight)
//   protocol       — the worker did not deliver a valid, complete result receipt
//   business       — the worker declared the work cannot be completed as specified
// Only the rate-limit class is retried, and only with a bounded backoff inside the
// run's own time budget; missing results and timeouts are reconciled, never blindly
// re-run. The classifier is pure so classification is testable and cannot silently
// change with log wording elsewhere.

const RATE_LIMIT = /(?:^|\D)429(?:\D|$)|rate[\s_-]?limit|too many requests|usage limit|quota|额度/i;
const NETWORK = /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network error|other side closed|TLS/i;
const MISSING_RESULT = /缺少结果文件|runner result\.json|coder-result\.json.*ENOENT|ENOENT[^]*result\.json/i;
const INVALID_RESULT = /结果 JSON 校验未通过|Invalid coder result|Missing or mismatched business identity|Business receipt identity mismatch/i;
// The declared Telegram file is part of the delivery contract: missing or ambiguous is a
// protocol failure the worker must fix before exiting, never a business judgement.
const DELIVERY_CONTRACT = /交付约束未通过|交付文件缺失|交付文件匹配不唯一|交付文件.*\(missing\)|交付文件.*\(ambiguous\)/;
const UNCHANGED_ARTIFACT = /baseline\.json 内容完全相同|Unchanged artifact/;
// 执行者主动声明无法完成：契约内合法的失败结果（监督器已按失败收据记录），
// 不能落进 invalid_result 的“格式错误”，否则真实原因会被校验噪音掩盖。
const WORKER_DECLINED = /^worker 声明无法完成（/;

/**
 * @param {{ phase?: string, reason?: string, error?: string, exitCode?: number|null, signal?: string|null,
 *   stderrTail?: string, business?: unknown }} input
 * @returns {{ category: 'cancelled'|'infrastructure'|'protocol'|'business'|'none'|'unknown',
 *   kind: string, retryable: boolean, detail: string }}
 */
export function classifyFailure(input = {}) {
  const reason = String(input.reason ?? '');
  const error = String(input.error ?? '');
  const stderrTail = String(input.stderrTail ?? '');
  const evidence = `${error}\n${stderrTail}`;

  if (reason === 'cancelled') {
    return { category: 'cancelled', kind: 'cancelled', retryable: false, detail: '停止请求已记录，运行按退出收据确认取消' };
  }
  if (reason === 'goal_complete') {
    return { category: 'none', kind: 'none', retryable: false, detail: '运行正常结束' };
  }
  if (reason === 'preflight_error') {
    return { category: 'infrastructure', kind: 'preflight', retryable: false, detail: '启动前失败：未产生任何执行副作用，可核对后安全重跑' };
  }
  if (WORKER_DECLINED.test(error)) {
    // 声明失败不是环境故障，也不能自动重跑：调整验收标准返工，或交人工取消。
    return { category: 'business', kind: 'worker_declined', retryable: false, detail: '执行者声明无法完成：需调整验收标准返工，或核对后取消目标' };
  }
  if (reason === 'timeout' || /timeout/i.test(error) && !RATE_LIMIT.test(evidence)) {
    return { category: 'infrastructure', kind: 'timeout', retryable: false, detail: 'worker 到时限未结束：结果不确定，先对账再决定，不自动重跑' };
  }
  if (RATE_LIMIT.test(evidence)) {
    return { category: 'infrastructure', kind: 'rate_limited', retryable: true, detail: '模型网关限流（429/quota）：按有上限退避重试，不新建目标' };
  }
  if (MISSING_RESULT.test(error)) {
    return { category: 'protocol', kind: 'missing_result', retryable: false, detail: 'worker 未提交结果文件：退出码不能作为成功证据' };
  }
  if (UNCHANGED_ARTIFACT.test(error)) {
    return { category: 'protocol', kind: 'unchanged_artifact', retryable: false, detail: '声明的产物与本轮基线一致：属于结果契约失败' };
  }
  if (DELIVERY_CONTRACT.test(error)) {
    return { category: 'protocol', kind: 'delivery_contract', retryable: false, detail: '交付文件（Telegram 附件）缺失或不唯一：属于交付契约失败，需修正产物后重跑验收' };
  }
  if (INVALID_RESULT.test(error)) {
    return { category: 'protocol', kind: 'invalid_result', retryable: false, detail: '结果 JSON 不符合契约：worker 应在退出前自检并纠正' };
  }
  if (NETWORK.test(evidence)) {
    return { category: 'infrastructure', kind: 'network', retryable: false, detail: '网络/连接失败：与业务结论无关，先对账' };
  }
  if (typeof input.exitCode === 'number' && input.exitCode !== 0) {
    return { category: 'infrastructure', kind: 'worker_exit', retryable: false, detail: `worker 退出码 ${input.exitCode}：无法据此判断是否执行过，先对账` };
  }
  if (error) {
    return { category: 'unknown', kind: 'unknown', retryable: false, detail: '未归类失败：保留收据，人工核查' };
  }
  return { category: 'unknown', kind: 'unknown', retryable: false, detail: '失败原因缺失：保留收据，人工核查' };
}

/** Machine-readable category line stored in the run receipt and surfaced in the failure text. */
export function failureLabel(failure) {
  // 声明失败属于业务类，但它不是“验收未通过”（没有产物可验收），单独命名避免误导。
  const kindName = { worker_declined: '执行者声明无法完成' }[failure.kind];
  const name = kindName ?? { infrastructure: '基础设施失败', protocol: '协议失败', business: '业务验收失败', cancelled: '已取消', unknown: '未归类失败', none: '无失败' }[failure.category] ?? failure.category;
  return `${failure.kind}（${name}）`;
}

/**
 * Server-directed waiting takes priority over our own backoff, and the parsed value is
 * returned **uncut**: a caller that cannot wait that long must stop and report the limit
 * instead of retrying earlier than the server allowed.
 */
export function parseRetryAfter(text, nowMs = Date.now()) {
  if (!text) return 0;
  const seconds = /retry[-_\s]?after["'\s:=]+([0-9]{1,9})\b/i.exec(text) ?? /\bretry after ([0-9]{1,9})\s*(?:s\b|sec\b|seconds\b)/i.exec(text);
  if (seconds) return Number(seconds[1]) * 1_000;
  const date = /retry[-_\s]?after["'\s:=]+([A-Z][a-z]{2}, ?[0-9]{1,2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT)/.exec(text);
  if (date) {
    const at = Date.parse(date[1]);
    if (Number.isFinite(at)) return Math.max(0, at - nowMs);
  }
  return 0;
}

/**
 * Traces of the failed attempt. These may only ever **refuse** a retry. Their absence is
 * never evidence of "no side effects": a worker can call tools that leave nothing in the
 * workspace (network calls, external systems, commands outside the baseline). Output bytes
 * are not a trace signal either, because the 429 text itself is written to stderr.
 */
export function retryTraces(activity = {}) {
  const traces = [];
  const drift = activity.drift;
  if (drift && ((drift.changed?.length ?? 0) || (drift.added?.length ?? 0) || (drift.removed?.length ?? 0))) {
    traces.push('工作区文件已变化');
  }
  if (activity.workerProgress) traces.push('worker 已写入阶段标记');
  if (activity.businessFile) traces.push('结果文件已出现');
  return traces;
}

/**
 * Permission to retry automatically must come from something provable or declared, never
 * from the absence of traces:
 *   never            (default) — never retry; stop and reconcile
 *   proven-no-tools  — only when no worker process was ever launched (preflight failure)
 *   isolated-readonly — only in a declared disposable read-only sandbox whose marker file
 *                       existed before the run, i.e. a task declared safe to repeat
 */
export function retryPermission(input = {}) {
  const mode = input.mode ?? 'never';
  if (mode === 'never') {
    return { allowed: false, basis: '默认策略', reason: '默认不自动重试：无法证明上一次尝试没有执行工具或外部副作用，先对账' };
  }
  if (mode === 'proven-no-tools') {
    return input.launchAttempted === false
      ? { allowed: true, basis: '未启动任何 worker 进程（可证明未执行工具）' }
      : { allowed: false, basis: 'worker 已启动', reason: '无法证明未执行工具：worker 进程已启动，停止并对账' };
  }
  if (mode === 'isolated-readonly') {
    const marker = input.declaration;
    if (!marker || marker.repeatable !== true || marker.readOnly !== true) {
      return { allowed: false, basis: '隔离只读声明缺失', reason: '没有可重复只读任务的声明文件（无法证明可安全重复），停止并对账' };
    }
    if (input.declarationPreexisting !== true) {
      return { allowed: false, basis: '隔离声明不是运行前就存在', reason: '隔离只读声明文件不是本次运行之前就存在的（无法排除 worker 自授），停止并对账' };
    }
    if (!input.isolatedCwdMatch) {
      return { allowed: false, basis: '隔离根目录不匹配', reason: '工作目录不是声明的隔离沙箱根（无法证明可安全重复），停止并对账' };
    }
    return { allowed: true, basis: '任务声明为可重复的隔离只读沙箱（声明先于本次运行存在）' };
  }
  return { allowed: false, basis: `未知重试策略 ${String(mode)}`, reason: `未知重试策略 ${String(mode)}：按不重试处理，先对账` };
}
