// Pi RPC 扩展交互弹窗（extension_ui_request）飞书适配层。
// 设计原因：
// Pi 在 RPC 模式下，当扩展（如 openpi 的删除保护）调用 ctx.ui.confirm / select / input / editor 时，
// 会向 stdout 发出 extension_ui_request 并阻塞等待 stdin 返回 extension_ui_response。
// 若桥接层不处理该事件，整个 Agent 回合将永久卡死。
// 本模块将阻塞型弹窗转为飞书提醒卡片，允许用户直接回复批准/拒绝/选择；
// 超时默认 fail-closed（拒绝/取消），绝不默认放行危险操作。

export const DEFAULT_DIALOG_TIMEOUT_MS = 120_000;
const BLOCKING_METHODS = new Set(['confirm', 'select', 'input', 'editor']);

const APPROVE_RE = /^(同意|确认|允许|批准|通过|好|好的|可以|y|yes|ok|confirm|approve)$/i;
const REJECT_RE = /^(拒绝|取消|不同意|不允许|拦截|否|不|n|no|cancel|reject|deny)$/i;

/** 判断 extension_ui_request 是否为会阻塞 Pi RPC 的交互弹窗。 */
export function isBlockingUiRequest(event) {
  return Boolean(event && event.type === 'extension_ui_request' && event.id && BLOCKING_METHODS.has(event.method));
}

/** 将 extension_ui_request 渲染为飞书警告卡片的标题与 Markdown 内容。 */
export function formatDialogCard(event, timeoutMs = DEFAULT_DIALOG_TIMEOUT_MS) {
  const sec = Math.max(1, Math.round(timeoutMs / 1000));
  const title = event.title ? `需要确认 · ${String(event.title).slice(0, 40)}` : '需要你的确认';
  const lines = [];

  if (event.method === 'confirm') {
    if (event.message) lines.push(String(event.message).trim());
    lines.push(
      '',
      `请直接回复 **\`同意\`**（或 \`y\`）允许执行，回复 **\`拒绝\`**（或 \`n\`）拦截取消。`,
      `> 安全策略：${sec} 秒内未回复将**自动拒绝**并继续当前对话。`,
    );
  } else if (event.method === 'select') {
    const options = Array.isArray(event.options) ? event.options : [];
    lines.push('请选择一项（直接回复序号或选项文本，回复 `取消` 放弃）：');
    options.forEach((opt, i) => lines.push(`${i + 1}. ${opt}`));
    lines.push('', `> ${sec} 秒内未回复将自动取消。`);
  } else {
    if (event.placeholder) lines.push(`提示：${event.placeholder}`);
    if (event.prefill) lines.push(`默认值：\`${event.prefill}\``);
    lines.push('', `请直接回复输入内容，或回复 **\`取消\`** 放弃（${sec} 秒超时自动取消）。`);
  }

  return { title, markdown: lines.join('\n') };
}

/**
 * 解析用户在飞书中的回复文本，返回要写回 Pi RPC stdin 的 extension_ui_response。
 * 若输入不合法（例如 confirm 时回复了无关文字），返回 { matched: false, hint } 让用户重答，不误判放行。
 */
export function parseDialogReply(event, userText) {
  const text = String(userText || '').trim();
  if (!text) return { matched: false, hint: '回复内容为空，请重新回复。' };

  if (event.method === 'confirm') {
    if (APPROVE_RE.test(text)) {
      return {
        matched: true,
        approved: true,
        response: { type: 'extension_ui_response', id: event.id, confirmed: true },
        ack: '✅ 已批准该操作，Agent 将继续执行。',
      };
    }
    if (REJECT_RE.test(text)) {
      return {
        matched: true,
        approved: false,
        response: { type: 'extension_ui_response', id: event.id, confirmed: false },
        ack: '❌ 已拒绝该操作，Agent 已收到拦截结果。',
      };
    }
    return {
      matched: false,
      hint: '当前有待确认操作，请回复 **`同意`** / **`y`** 允许，或回复 **`拒绝`** / **`n`** 取消。',
    };
  }

  if (event.method === 'select') {
    if (REJECT_RE.test(text)) {
      return {
        matched: true,
        approved: false,
        response: { type: 'extension_ui_response', id: event.id, cancelled: true },
        ack: '⏹️ 已取消选择。',
      };
    }
    const options = Array.isArray(event.options) ? event.options : [];
    const num = Number(text);
    if (Number.isInteger(num) && num >= 1 && num <= options.length) {
      const value = options[num - 1];
      return {
        matched: true,
        approved: true,
        response: { type: 'extension_ui_response', id: event.id, value },
        ack: `✅ 已选择：**${value}**`,
      };
    }
    const exact = options.find((o) => String(o).toLowerCase() === text.toLowerCase());
    if (exact !== undefined) {
      return {
        matched: true,
        approved: true,
        response: { type: 'extension_ui_response', id: event.id, value: exact },
        ack: `✅ 已选择：**${exact}**`,
      };
    }
    return {
      matched: false,
      hint: `请回复 \`1\` 到 \`${options.length}\` 之间的序号，或回复 \`取消\`。`,
    };
  }

  // input / editor
  if (REJECT_RE.test(text)) {
    return {
      matched: true,
      approved: false,
      response: { type: 'extension_ui_response', id: event.id, cancelled: true },
      ack: '⏹️ 已取消输入。',
    };
  }
  return {
    matched: true,
    approved: true,
    response: { type: 'extension_ui_response', id: event.id, value: text },
    ack: '✅ 已提交输入，继续执行。',
  };
}

/** 构造超时或强制中断时的安全拒绝/取消响应（绝不默认批准）。 */
export function buildCancelDialogResponse(event) {
  if (event.method === 'confirm') {
    return { type: 'extension_ui_response', id: event.id, confirmed: false };
  }
  return { type: 'extension_ui_response', id: event.id, cancelled: true };
}

/**
 * 按会话管理待处理弹窗，保证：
 * - 同一时间每个 chatId 追踪当前挂起的 extension_ui_request；
 * - 用户回复优先路由到这里消费，不误入任务队列；
 * - 超时或 /abort / /reset / 进程关闭时自动 fail-closed 清理。
 */
export class PendingDialogManager {
  constructor() {
    this.byChat = new Map();
  }

  has(chatId) {
    return this.byChat.has(chatId);
  }

  register({ chatId, event, sendResponse, onTimeout, timeoutMs }) {
    // 若同一会话已有旧弹窗未结，先安全取消旧的，避免孤儿挂起
    this.cancel(chatId, 'superseded');

    const effectiveTimeout = Math.min(
      300_000,
      Math.max(5_000, Number(timeoutMs || event.timeout || DEFAULT_DIALOG_TIMEOUT_MS)),
    );
    const timer = setTimeout(() => {
      const active = this.byChat.get(chatId);
      if (!active || active.event.id !== event.id) return;
      this.byChat.delete(chatId);
      try { sendResponse(buildCancelDialogResponse(event)); } catch {}
      onTimeout?.(event, effectiveTimeout);
    }, effectiveTimeout);
    timer.unref?.();

    this.byChat.set(chatId, { event, sendResponse, timer, timeoutMs: effectiveTimeout });
    return effectiveTimeout;
  }

  /** 尝试用用户消息回答当前挂起弹窗；返回 { handled, matched, ack?, hint? }。 */
  handleUserReply(chatId, text) {
    const active = this.byChat.get(chatId);
    if (!active) return { handled: false, matched: false };
    const parsed = parseDialogReply(active.event, text);
    if (!parsed.matched) {
      return { handled: true, matched: false, hint: parsed.hint };
    }
    clearTimeout(active.timer);
    this.byChat.delete(chatId);
    active.sendResponse(parsed.response);
    return { handled: true, matched: true, ack: parsed.ack, approved: parsed.approved };
  }

  /** 安全拒绝/取消指定会话当前挂起弹窗（用于 /abort、/reset 或子进程退出）。 */
  cancel(chatId, _reason = 'cancelled') {
    const active = this.byChat.get(chatId);
    if (!active) return false;
    clearTimeout(active.timer);
    this.byChat.delete(chatId);
    try { active.sendResponse(buildCancelDialogResponse(active.event)); } catch {}
    return true;
  }
}
