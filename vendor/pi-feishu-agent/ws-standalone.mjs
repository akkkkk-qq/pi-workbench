#!/usr/bin/env node
import { dataDirectory, spawnPi, spawnPiSync } from './windows-runtime.mjs';
import * as lark from '@larksuiteoapi/node-sdk';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir, access, chmod, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import {
  POST_CHUNK_MAX,
  TEXT_CHUNK_MAX,
  POST_CONTENT_INVALID_RE,
  stripMarkdown,
  buildPostPayload,
  splitLongText,
} from './render.mjs';
import { FeishuCardClient, FeishuCardStream, replyStaticCard, isThreadReplyUnsupportedError } from './card.mjs';
import {
  parseInboundMessage,
  downloadInboundAttachments,
  extractOutboundAttachments,
  sendLocalAttachment,
} from './media.mjs';
import {
  isBlockingUiRequest,
  formatDialogCard,
  buildCancelDialogResponse,
  PendingDialogManager,
} from './dialog.mjs';

const DATA_DIR = dataDirectory;
const CONFIG_PATH = process.env.PI_FEISHU_AGENT_CONFIG || join(DATA_DIR, 'config.json');
const LEGACY_CONFIG_PATH = join(homedir(), '.pi/agent/extensions/feishu-bridge/config.json');
const STATE_PATH = join(DATA_DIR, 'state.json');
const INBOX_DIR = join(DATA_DIR, 'inbox');
const PLIST_PATH = join(homedir(), 'Library/LaunchAgents/com.pi-feishu-agent.plist');
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const CWD = process.env.FEISHU_PI_CWD || homedir();
const PLATFORM = String(process.env.FEISHU_DOMAIN || 'feishu').toLowerCase();
const IS_LARK = PLATFORM === 'lark';
const OPEN_BASE_URL = (process.env.FEISHU_OPEN_BASE_URL || (IS_LARK ? 'https://open.larksuite.com' : 'https://open.feishu.cn')).replace(/\/+$/, '');
const WS_DOMAIN = process.env.FEISHU_OPEN_BASE_URL ? OPEN_BASE_URL : (IS_LARK ? lark.Domain.Lark : lark.Domain.Feishu);
const PROVIDER = process.env.FEISHU_PI_PROVIDER || '';
const MODEL = process.env.FEISHU_PI_MODEL || '';
const THINKING = process.env.FEISHU_PI_THINKING || '';
const CARD_MODE = String(process.env.FEISHU_CARD_MODE || 'auto').toLowerCase();
const REPLY_IN_THREAD_ENV = process.env.FEISHU_REPLY_IN_THREAD ? String(process.env.FEISHU_REPLY_IN_THREAD).toLowerCase() : '';
const THREAD_SESSION_ENV = process.env.FEISHU_THREAD_SESSION ? String(process.env.FEISHU_THREAD_SESSION).toLowerCase() : '';
const MAX_IDLE_AGENTS = Number(process.env.FEISHU_MAX_IDLE_AGENTS || 6);
const MAX_REPLY_CHARS = Number(process.env.FEISHU_REPLY_MAX_CHARS || 16000);
const RPC_TIMEOUT_MS = Number(process.env.FEISHU_RPC_TIMEOUT_MS || 30 * 60 * 1000);
const MAX_REVIEW_ROUNDS = Number(process.env.FEISHU_REVIEW_ROUNDS || 1);
const LOG_CONTENT = process.env.FEISHU_LOG_CONTENT === '1';

const ATTACHMENT_HINT =
  '若用户明确要求把本机图片或文件发回飞书聊天，在最终回复末尾单独一行写出 [FEISHU_IMAGE: 绝对或相对路径] 或 [FEISHU_FILE: 绝对或相对路径]（系统会自动上传发送并清理该标记，禁止发送任何密钥/凭据文件）。';

const ROLE_PROMPTS = {
  Direct: `你是飞书远程控制里的 Direct Pi Agent。用户通过飞书直接指挥这台电脑。你可以读写文件、执行 bash、使用已安装的 Pi package/skills/extensions；如需网页或浏览器，优先使用可用的 web/browser 工具或本机 Chrome/Playwright。回复支持标准 Markdown（含表格与代码块）。${ATTACHMENT_HINT}要求：少寒暄、快速执行、结果简洁。遇到危险操作先说明风险。`,
  Manager: `你是飞书群里的 Manager Agent。职责：把用户需求拆成可执行计划，定义验收标准，给 Coder 明确任务。你不直接改文件。输出简洁中文，包含：计划、交给 Coder 的任务、验收标准。`,
  Coder: `你是飞书群里的 Coder Agent，运行在用户电脑的 Pi agent 中。你可以读写文件、执行 bash、必要时用本机 Chrome/Playwright 自动化。职责：按 Manager/Reviewer 的要求实际推进工作。完成后用简洁中文说明改了什么、跑了什么验证、还剩什么。不要空谈，能执行就执行。${ATTACHMENT_HINT}`,
  Reviewer: `你是飞书群里的 Reviewer Agent。职责：检查 Coder 结果是否满足用户目标。你可以读文件、跑命令验证。输出必须以 REVIEW: PASS 或 REVIEW: FAIL 开头；FAIL 时给出具体返工清单。`,
};

const queue = [];
const seen = new Set();
const agents = new Map();
const pendingDialogs = new PendingDialogManager();
let draining = false;
let config;
let cardClient;
let tokenCache = { value: '', expiresAt: 0 };

function newPairingCode() { return randomBytes(8).toString('hex'); }

function modelArgs() {
  const args = [];
  if (PROVIDER) args.push('--provider', PROVIDER);
  if (MODEL) args.push('--model', MODEL);
  if (THINKING) args.push('--thinking', THINKING);
  return args;
}

function modelLabel() {
  if (!PROVIDER && !MODEL && !THINKING) return 'Pi defaults';
  const model = PROVIDER || MODEL ? `${PROVIDER || 'default'}/${MODEL || 'default'}` : 'Pi default model';
  return THINKING ? `${model}:${THINKING}` : model;
}

async function loadConfig() {
  for (const path of [CONFIG_PATH, LEGACY_CONFIG_PATH]) {
    try {
      const c = JSON.parse(await readFile(path, 'utf8'));
      return { reply_max_chars: MAX_REPLY_CHARS, mode: 'fast', ...c };
    } catch {}
  }
  return {
    app_id: process.env.FEISHU_APP_ID || '',
    app_secret: process.env.FEISHU_APP_SECRET || '',
    encrypt_key: process.env.FEISHU_ENCRYPT_KEY || '',
    verification_token: process.env.FEISHU_VERIFICATION_TOKEN || '',
    reply_max_chars: MAX_REPLY_CHARS,
    allow_all: false,
    allowed_chat_ids: [],
    allowed_open_ids: [],
    pairing_code: newPairingCode(),
    mode: 'fast',
  };
}

async function loadState() {
  try { return JSON.parse(await readFile(STATE_PATH, 'utf8')); } catch { return { jobs: [] }; }
}

async function saveState(state) {
  await mkdir(dirname(STATE_PATH), { recursive: true });
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await chmod(STATE_PATH, 0o600);
}

async function saveRuntimeConfig() {
  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(CONFIG_PATH, 0o600);
}

function nowIso() { return new Date().toISOString(); }
function shortId() { return Math.random().toString(36).slice(2, 9); }

/** 获取自建应用 tenant_access_token（IM 与 CardKit 接口均要求该 token）。 */
async function tenantToken() {
  if (tokenCache.value && Date.now() < tokenCache.expiresAt - 60_000) return tokenCache.value;
  const res = await fetch(`${OPEN_BASE_URL}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: config.app_id, app_secret: config.app_secret }),
  });
  const data = await res.json().catch(() => ({}));
  const token = data.tenant_access_token || data.app_access_token;
  if (!res.ok || data.code || !token) throw new Error(`Token error: ${JSON.stringify(data)}`);
  const ttlSeconds = Number(data.expire || data.expires_in || 7200);
  tokenCache = { value: token, expiresAt: Date.now() + ttlSeconds * 1000 };
  return tokenCache.value;
}

function limitReply(text) {
  const max = Number(config.reply_max_chars || MAX_REPLY_CHARS);
  return text.length > max ? `${text.slice(0, max)}\n\n……输出过长，已截断 ${text.length - max} 字。` : text;
}

async function sendChunk(t, messageId, chunk, { chatId = '', replyInThread } = {}) {
  const useThread = cardClient ? cardClient.shouldReplyInThread(chatId, replyInThread) : false;
  const doPost = async (msgType, content, inThread) => {
    const res = await fetch(`${OPEN_BASE_URL}/open-apis/im/v1/messages/${messageId}/reply`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: msgType, content, ...(inThread ? { reply_in_thread: true } : {}) }),
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok && !body.code, status: res.status, body };
  };

  const postPayload = buildPostPayload(chunk);
  if (postPayload) {
    let r = await doPost('post', postPayload, useThread);
    if (!r.ok && useThread && isThreadReplyUnsupportedError(r.body)) {
      cardClient?.markThreadUnsupported(chatId);
      r = await doPost('post', postPayload, false);
    }
    if (r.ok) return r.body?.data?.message_id || null;
    if (!POST_CONTENT_INVALID_RE.test(JSON.stringify(r.body))) {
      throw new Error(`Reply failed: ${r.status} ${JSON.stringify(r.body)}`);
    }
    console.warn('[post rejected; falling back to text]');
  }
  const stillThread = cardClient ? cardClient.shouldReplyInThread(chatId, replyInThread) : false;
  let r = await doPost('text', JSON.stringify({ text: stripMarkdown(chunk) }), stillThread);
  if (!r.ok && stillThread && isThreadReplyUnsupportedError(r.body)) {
    cardClient?.markThreadUnsupported(chatId);
    r = await doPost('text', JSON.stringify({ text: stripMarkdown(chunk) }), false);
  }
  if (!r.ok) throw new Error(`Reply failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body?.data?.message_id || null;
}

/** post + 纯文本兜底回复（卡片接口不可用或显式 FEISHU_CARD_MODE=post 时使用）。 */
async function reply(messageId, text, replyOpts = {}) {
  const t = await tenantToken();
  const chunks = splitLongText(limitReply(text), POST_CHUNK_MAX);
  const ids = [];
  for (const chunk of chunks) {
    ids.push(await sendChunk(t, messageId, chunk, replyOpts));
  }
  return ids[0] || null;
}

async function addTyping(messageId) {
  try {
    const t = await tenantToken();
    await fetch(`${OPEN_BASE_URL}/open-apis/im/v1/messages/${messageId}/reactions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reaction_type: { emoji_type: 'TYPING' } }),
    });
  } catch (e) { console.warn('[typing add failed]', e.message); }
}

async function removeTyping(messageId) {
  try {
    const t = await tenantToken();
    const res = await fetch(`${OPEN_BASE_URL}/open-apis/im/v1/messages/${messageId}/reactions?page_size=50`, {
      headers: { Authorization: `Bearer ${t}` },
    });
    const body = await res.json().catch(() => ({}));
    const items = body?.data?.items || [];
    for (const item of items) {
      if (item?.reaction_type?.emoji_type === 'TYPING' && item?.reaction_id) {
        await fetch(`${OPEN_BASE_URL}/open-apis/im/v1/messages/${messageId}/reactions/${item.reaction_id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${t}` },
        });
      }
    }
  } catch (e) { console.warn('[typing remove failed]', e.message); }
}

function compact(text, max = 14000) {
  text = String(text || '').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n……[截断 ${text.length - max} 字]`;
}

/** 提取工具入参简短摘要，展示在折叠面板里；屏蔽疑似密钥参数。 */
function summarizeToolArgs(toolName, args) {
  if (!args || typeof args !== 'object') return '';
  const candidate = args.path || args.file_path || args.filePath || args.command || args.query || args.url || '';
  if (!candidate || typeof candidate !== 'string') return '';
  let text = candidate.replace(/\s+/g, ' ').trim();
  if (/(sk-[a-z0-9]{10,}|bearer\s+\S+|token["'=:\s]+\S{8,}|secret["'=:\s]+\S{6,})/i.test(text)) {
    return '[含敏感参数已省略]';
  }
  if (toolName === 'read' || toolName === 'edit' || toolName === 'write') {
    text = basename(text) || text;
  }
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

function isGreeting(text) {
  return /^(hi|hello|你好|在吗|ping|哈喽|嗨)[。！!\s]*$/i.test(text.trim());
}

function parseRoute(text, hasMedia = false) {
  const t = String(text || '').trim();
  if (!hasMedia) {
    if (/^(\/help|帮助|help)$/i.test(t)) return { kind: 'help' };
    if (/^(\/status|状态|status)$/i.test(t)) return { kind: 'status' };
    if (/^(\/model|模型|model)$/i.test(t)) return { kind: 'model' };
    if (/^(\/abort|停止|中止|abort)$/i.test(t)) return { kind: 'abort' };
    if (/^(\/reset|重置|reset)$/i.test(t)) return { kind: 'reset' };
    const threadMatch = t.match(/^(\/thread|话题)(?:\s+(on|off|auto|isolate|shared|status))?$/i);
    if (threadMatch) return { kind: 'thread', arg: (threadMatch[2] || 'status').toLowerCase() };
    const sendMatch = t.match(/^(\/send|发送文件|发文件)\s+([\s\S]+)/i);
    if (sendMatch) return { kind: 'send', path: sendMatch[2].trim().replace(/^["'`]|["'`]$/g, '') };
  }
  const direct = t.match(/^(直接|direct|\/direct)\s+([\s\S]+)/i);
  if (direct) return { kind: 'direct', text: direct[2].trim() };
  const team = t.match(/^(团队|自动|team|\/team)\s+([\s\S]+)/i);
  if (team) return { kind: 'team', text: team[2].trim() };
  return { kind: 'direct', text: t };
}

class RpcAgent {
  constructor(role, { noTools = false } = {}) {
    this.role = role;
    this.noTools = noTools;
    this.proc = null;
    this.buf = '';
    this.pending = new Map();
    this.current = null;
    this.seq = 0;
    this.ready = false;
  }

  args() {
    const args = [
      '--mode', 'rpc',
      ...modelArgs(),
      '--append-system-prompt', ROLE_PROMPTS[this.role] || ROLE_PROMPTS.Direct,
      '--name', `feishu-${this.role.toLowerCase()}`,
    ];
    if (this.noTools) args.push('--no-tools');
    return args;
  }

  start() {
    if (this.proc && !this.proc.killed) return;
    const args = this.args();
    console.log(`[rpc:${this.role}:spawn]`, args.join(' '));
    const proc = spawnPi(args, { cwd: CWD, shell: false, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.buf = '';
    this.ready = true;
    proc.stdout.on('data', (d) => this.onStdout(d.toString()));
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      if (s.trim()) console.error(`[rpc:${this.role}:stderr]`, s.slice(0, 2000));
    });
    proc.on('close', (code, signal) => {
      console.error(`[rpc:${this.role}:close]`, { code, signal });
      if (this.proc !== proc) return;
      this.ready = false;
      this.proc = null;
      const error = new Error(`RPC ${this.role} closed`);
      for (const [, p] of this.pending) p.reject(error);
      this.pending.clear();
      if (this.current) {
        clearTimeout(this.current.timer);
        this.current.reject(error);
        this.current = null;
      }
    });
  }

  onStdout(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { console.error(`[rpc:${this.role}:bad-json]`, line.slice(0, 500)); continue; }
      this.onEvent(event);
    }
  }

  onEvent(event) {
    if (event.type === 'response' && event.id && this.pending.has(event.id)) {
      const p = this.pending.get(event.id);
      this.pending.delete(event.id);
      event.success ? p.resolve(event) : p.reject(new Error(event.error || `${event.command || 'command'} failed`));
      return;
    }
    if (event.type === 'message_start' && event.message?.role === 'assistant' && this.current) {
      // 多工具回合中每条新 assistant 消息重置流式缓冲，避免把工具前的过渡句拼接进最终正文
      this.current.delta = '';
      return;
    }
    if (event.type === 'message_update' && this.current) {
      const delta = event.assistantMessageEvent;
      if (delta?.type === 'thinking_delta') {
        this.current.onThinking?.();
      } else if (delta?.type === 'text_delta') {
        this.current.delta += delta.delta || '';
        this.current.onTextDelta?.(this.current.delta);
      }
      return;
    }
    if (event.type === 'tool_execution_start' && this.current) {
      const name = event.toolName || 'tool';
      const detail = summarizeToolArgs(name, event.args);
      console.log(`[rpc:${this.role}:tool:start]`, name);
      this.current.onToolStart?.({ toolCallId: event.toolCallId, name, detail });
      return;
    }
    if (event.type === 'tool_execution_end' && this.current) {
      const name = event.toolName || 'tool';
      console.log(`[rpc:${this.role}:tool:end]`, name, event.isError ? 'error' : 'ok');
      this.current.onToolEnd?.({ toolCallId: event.toolCallId, name, isError: Boolean(event.isError) });
      return;
    }
    if (isBlockingUiRequest(event)) {
      console.log(`[rpc:${this.role}:ui_request]`, event.method, event.title || '');
      if (this.current?.onUiRequest) {
        this.current.onUiRequest(event, (resp) => this.sendRaw(resp));
      } else {
        // 无活跃前端交互处理器时立即 fail-closed，绝不让 RPC 进程永久挂死
        this.sendRaw(buildCancelDialogResponse(event));
      }
      return;
    }
    if (event.type === 'agent_settled' && this.current) {
      const run = this.current;
      const aborted = Boolean(event.aborted);
      this.current = null;
      clearTimeout(run.timer);
      this.command({ type: 'get_last_assistant_text' })
        .then((resp) => {
          const text = resp.data?.text || run.delta || (aborted ? '已按指令中止当前任务。' : `${this.role} 完成，但没有文本输出。`);
          run.resolve({ text, aborted });
        })
        .catch((err) => run.reject(err));
    }
  }

  sendRaw(obj) {
    if (!this.proc || this.proc.killed || !this.proc.stdin?.writable) return false;
    try {
      this.proc.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  command(cmd) {
    this.start();
    const id = `${this.role}-${++this.seq}-${shortId()}`;
    const payload = { id, ...cmd };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify(payload) + '\n', (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async getState() {
    if (!this.proc) return null;
    try {
      const resp = await this.command({ type: 'get_state' });
      return resp.data || null;
    } catch {
      return null;
    }
  }

  async prompt(message, options = {}) {
    if (this.current) throw new Error(`${this.role} is already running`);
    this.start();
    return new Promise(async (resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.current) this.current = null;
        reject(new Error(`${this.role} timeout after ${Math.round(RPC_TIMEOUT_MS / 1000)}s`));
        this.abort().catch(() => {});
      }, RPC_TIMEOUT_MS);
      this.current = {
        resolve,
        reject,
        timer,
        delta: '',
        onThinking: options.onThinking,
        onToolStart: options.onToolStart,
        onToolEnd: options.onToolEnd,
        onTextDelta: options.onTextDelta,
        onUiRequest: options.onUiRequest,
      };
      try {
        const cmd = { type: 'prompt', message };
        if (Array.isArray(options.images) && options.images.length > 0) {
          cmd.images = options.images;
        }
        await this.command(cmd);
      } catch (err) {
        clearTimeout(timer);
        if (this.current) this.current = null;
        reject(err);
      }
    });
  }

  async abort() {
    if (!this.proc) return;
    try { await this.command({ type: 'abort' }); } catch {}
  }

  stop(reason = 'stopped') {
    const error = new Error(`RPC ${this.role} ${reason}`);
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    for (const [, p] of this.pending) p.reject(error);
    this.pending.clear();
    if (this.current) {
      clearTimeout(this.current.timer);
      this.current.reject(error);
      this.current = null;
    }
    try { proc?.kill('SIGTERM'); } catch {}
  }

  status() {
    return `${this.role}: ${this.proc ? (this.current ? 'running' : 'idle') : 'stopped'}`;
  }
}

function effectiveReplyInThreadMode() {
  return REPLY_IN_THREAD_ENV || String(config?.reply_in_thread || 'auto').toLowerCase();
}

function effectiveThreadSessionMode() {
  return THREAD_SESSION_ENV || String(config?.thread_session || 'group').toLowerCase();
}

/**
 * 计算当前消息归属的 Agent 会话域：
 * - 群聊（或显式开启 always）：按话题根消息隔离（root_id || message_id），同一话题内追问命中同一常驻 Agent；
 * - 单聊默认（group 模式）：共享该单聊上下文，无论用户在主界面还是话题内追问都不会突然断片，同时仍以话题形式回复。
 */
function resolveSessionScope(job) {
  const mode = effectiveThreadSessionMode();
  const threadSupported = !(cardClient && cardClient.threadUnsupportedChats.has(job.chatId));
  if (mode === 'off' || !threadSupported) return job.chatId || 'unknown';
  if (mode === 'always' || job.chatType === 'group') {
    const anchor = job.rootId || job.messageId;
    return anchor ? `${job.chatId || 'unknown'}#t:${anchor}` : (job.chatId || 'unknown');
  }
  return job.chatId || 'unknown';
}

function agentKey(scope, role) { return `${scope || 'unknown'}:${role}`; }

function getChatAgents(chatId) {
  const prefix = `${chatId || 'unknown'}`;
  return [...agents.entries()].filter(([key]) => key.startsWith(`${prefix}:`) || key.startsWith(`${prefix}#t:`));
}

function evictIdleAgentsIfNeeded() {
  const idle = [...agents.entries()]
    .filter(([, a]) => a.proc && !a.current)
    .sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
  while (idle.length > MAX_IDLE_AGENTS) {
    const [oldKey, oldAgent] = idle.shift();
    console.log('[rpc:lru-evict]', oldKey);
    oldAgent.stop('lru-evicted');
    agents.delete(oldKey);
  }
}

function getAgent(role, scope) {
  const key = agentKey(scope, role);
  if (!agents.has(key)) {
    evictIdleAgentsIfNeeded();
    const noTools = role === 'Manager';
    agents.set(key, new RpcAgent(role, { noTools }));
  }
  const agent = agents.get(key);
  agent.lastUsedAt = Date.now();
  return agent;
}

/** 构造送给 Pi 的提示词（融合入站文本与已下载的本地图片/文件说明）。 */
function buildPromptWithAttachments(userText, downloaded) {
  const lines = [];
  if (userText) lines.push(userText);

  if (downloaded.savedImages.length) {
    lines.push('');
    lines.push('【用户随消息发送了图片】');
    for (const img of downloaded.savedImages) {
      lines.push(`- 本地路径：${img.path} (${img.mimeType}, ${(img.bytes / 1024).toFixed(1)} KB)`);
    }
    if (downloaded.rpcImages.length) {
      lines.push('（图片已作为多模态视觉输入直接附上，可直接查看内容；如需脚本处理也可读取上述本地路径。）');
    } else {
      lines.push('（图片格式或体积未直接内嵌到视觉输入，请按上述本地路径读取分析。）');
    }
  }

  if (downloaded.savedFiles.length) {
    lines.push('');
    lines.push('【用户随消息发送了文件】');
    for (const f of downloaded.savedFiles) {
      lines.push(`- 文件名：${f.name} | 本地路径：${f.path} (${f.mimeType}, ${(f.bytes / 1024).toFixed(1)} KB)`);
    }
    lines.push('（请按需直接读取或处理上述本地文件。）');
  }

  if (downloaded.errors.length) {
    lines.push('');
    lines.push(`【部分附件下载失败】\n${downloaded.errors.map((e) => `- ${e}`).join('\n')}`);
  }

  if (!userText && (downloaded.savedImages.length || downloaded.savedFiles.length)) {
    lines.unshift('用户发送了图片/文件但未附带文字，请先说明你看到了什么内容，并询问需要如何处理。');
  }

  return lines.join('\n').trim();
}

/** 发送模型回复中声明的 [FEISHU_IMAGE:] / [FEISHU_FILE:] 附件，并返回投递摘要。 */
async function deliverOutboundAttachments(job, attachments) {
  const sent = [];
  const failed = [];
  for (const item of attachments) {
    try {
      const result = await sendLocalAttachment({
        openBaseUrl: OPEN_BASE_URL,
        getToken: tenantToken,
        replyToMessageId: job.messageId,
        filePath: item.rawPath,
        cwd: CWD,
        kind: item.kind,
        replyInThread: cardClient.shouldReplyInThread(job.chatId),
        onThreadUnsupported: () => cardClient.markThreadUnsupported(job.chatId),
      });
      sent.push(`${result.kind === 'image' ? '🖼️' : '📎'} ${result.fileName}`);
    } catch (err) {
      console.error('[outbound attachment failed]', item.rawPath, err.message);
      failed.push(`${item.rawPath}: ${err.message}`);
    }
  }
  return { sent, failed };
}

/**
 * 将 Pi RPC 的阻塞式 extension_ui_request（例如删除保护确认弹窗）转发到飞书卡片等待用户回复，
 * 超时自动 fail-closed 拒绝，避免整个 Agent 回合永久卡死。
 */
function createUiRequestHandler(job) {
  return (event, sendResponse) => {
    const timeoutMs = pendingDialogs.register({
      chatId: job.chatId,
      event,
      sendResponse,
      onTimeout: (_ev, ms) => {
        console.warn('[ui_request:timeout]', job.chatId, event.method, event.title || '');
        replyStaticCard(cardClient, job.messageId, {
          chatId: job.chatId,
          title: '确认已超时',
          status: 'warning',
          markdown: `超过 ${Math.round(ms / 1000)} 秒未收到回复，已按安全策略**自动拒绝/取消**该操作，Agent 将继续处理。`,
        }, reply).catch((err) => console.error('[ui_request timeout notify failed]', err.message));
      },
    });
    const card = formatDialogCard(event, timeoutMs);
    replyStaticCard(cardClient, job.messageId, {
      chatId: job.chatId,
      title: card.title,
      status: 'warning',
      markdown: card.markdown,
    }, reply).catch((err) => {
      console.error('[ui_request card send failed; fail-closed]', err.message);
      pendingDialogs.cancel(job.chatId, 'card_send_failed');
    });
  };
}

async function runDirect(job) {
  const scope = resolveSessionScope(job);
  const stream = new FeishuCardStream({
    client: cardClient,
    replyToMessageId: job.messageId,
    chatId: job.chatId,
    title: 'Direct Agent',
    modelLabel: modelLabel(),
    fallbackReply: reply,
  });

  addTyping(job.messageId);
  await stream.ensureStarted();

  try {
    const downloaded = await downloadInboundAttachments({
      openBaseUrl: OPEN_BASE_URL,
      getToken: tenantToken,
      messageId: job.messageId,
      parsed: job.parsed,
      inboxDir: INBOX_DIR,
    });

    if (!job.text && !downloaded.savedImages.length && !downloaded.savedFiles.length && downloaded.errors.length) {
      await stream.finalize({
        status: 'error',
        text: `无法读取你发送的附件：\n${downloaded.errors.map((e) => `- ${e}`).join('\n')}`,
      });
      await removeTyping(job.messageId);
      return;
    }

    const promptBody = buildPromptWithAttachments(job.text, downloaded);
    const result = await getAgent('Direct', scope).prompt(
      `来自飞书远程指挥。请执行用户要求并给出简明结果。\n\n${promptBody}`,
      {
        images: downloaded.rpcImages,
        onThinking: () => stream.onThinking(),
        onToolStart: (info) => stream.onToolStart(info),
        onToolEnd: (info) => stream.onToolEnd(info),
        onTextDelta: (full) => stream.onTextDelta(full),
        onUiRequest: createUiRequestHandler(job),
      },
    );

    const { cleanText, attachments } = extractOutboundAttachments(result.text);
    const delivery = attachments.length ? await deliverOutboundAttachments(job, attachments) : { sent: [], failed: [] };

    let finalMarkdown = compact(cleanText || (delivery.sent.length ? '已发送所请求的附件。' : '（无文本输出）'), Number(config.reply_max_chars || MAX_REPLY_CHARS));
    if (delivery.failed.length) {
      finalMarkdown += `\n\n> ⚠️ 以下附件未能发出：\n${delivery.failed.map((e) => `> - ${e}`).join('\n')}`;
    }

    const extraFooter = delivery.sent.length ? `已发附件 ${delivery.sent.length} 个` : '';
    await stream.finalize({
      status: result.aborted ? 'aborted' : 'done',
      text: finalMarkdown,
      extraFooter,
    });
    await removeTyping(job.messageId);
  } catch (e) {
    try {
      await stream.finalize({
        status: 'error',
        text: `处理失败：${e.message || e}`,
      });
      if (e && typeof e === 'object') e._reportedToCard = true;
    } catch {}
    await removeTyping(job.messageId);
    throw e;
  } finally {
    pendingDialogs.cancel(job.chatId, 'turn_ended');
  }
}

async function runTeamStage({ job, scope, role, title, promptText, images = [] }) {
  const stream = new FeishuCardStream({
    client: cardClient,
    replyToMessageId: job.messageId,
    chatId: job.chatId,
    title,
    modelLabel: modelLabel(),
    fallbackReply: reply,
  });
  await stream.ensureStarted();
  try {
    const result = await getAgent(role, scope).prompt(promptText, {
      images,
      onThinking: () => stream.onThinking(),
      onToolStart: (info) => stream.onToolStart(info),
      onToolEnd: (info) => stream.onToolEnd(info),
      onTextDelta: (full) => stream.onTextDelta(full),
      onUiRequest: createUiRequestHandler(job),
    });
    const { cleanText, attachments } = extractOutboundAttachments(result.text);
    const delivery = attachments.length ? await deliverOutboundAttachments(job, attachments) : { sent: [], failed: [] };
    let text = compact(cleanText || '（无文本输出）', 10000);
    if (delivery.failed.length) {
      text += `\n\n> ⚠️ 以下附件未能发出：\n${delivery.failed.map((e) => `> - ${e}`).join('\n')}`;
    }
    await stream.finalize({
      status: result.aborted ? 'aborted' : 'done',
      text,
      extraFooter: delivery.sent.length ? `已发附件 ${delivery.sent.length} 个` : '',
    });
    return { text: cleanText, aborted: result.aborted };
  } catch (err) {
    try {
      await stream.finalize({ status: 'error', text: `阶段执行失败：${err.message || err}` });
      if (err && typeof err === 'object') err._reportedToCard = true;
    } catch {}
    throw err;
  } finally {
    pendingDialogs.cancel(job.chatId, 'stage_ended');
  }
}

async function runTeam(job) {
  const scope = resolveSessionScope(job);
  const state = await loadState();
  const jobRecord = { id: job.messageId, chatId: job.chatId, text: job.text, startedAt: nowIso(), status: 'running' };
  state.jobs = [jobRecord, ...(state.jobs || [])].slice(0, 50);
  await saveState(state);

  addTyping(job.messageId);
  const downloaded = await downloadInboundAttachments({
    openBaseUrl: OPEN_BASE_URL,
    getToken: tenantToken,
    messageId: job.messageId,
    parsed: job.parsed,
    inboxDir: INBOX_DIR,
  });
  const taskBody = buildPromptWithAttachments(job.text, downloaded);

  await replyStaticCard(cardClient, job.messageId, {
    chatId: job.chatId,
    title: 'Team 工作流启动',
    status: 'info',
    markdown: `流程：**Manager → Coder → Reviewer**\n\n**任务**：${compact(job.text || '（见附件）', 500)}`,
  }, reply);

  const managerRes = await runTeamStage({
    job,
    scope,
    role: 'Manager',
    title: 'Manager · 任务拆解',
    promptText: `用户在飞书群里提出任务：\n${taskBody}\n\n请拆解成一个短计划，并给 Coder 明确执行 brief。注意：这是一个自动推进工作流，少问用户，多给可执行步骤。`,
    images: downloaded.rpcImages,
  });
  const manager = managerRes.text;

  let coderRes = await runTeamStage({
    job,
    scope,
    role: 'Coder',
    title: 'Coder · 执行实现',
    promptText: `原始用户任务：\n${taskBody}\n\nManager 计划：\n${manager}\n\n请作为 Coder Agent 直接执行。能改文件/跑命令就执行，不要只给建议。最后汇报结果和验证。`,
    images: downloaded.rpcImages,
  });
  let coder = coderRes.text;

  let reviewer = '';
  let passed = false;
  for (let round = 0; round <= MAX_REVIEW_ROUNDS; round++) {
    const revRes = await runTeamStage({
      job,
      scope,
      role: 'Reviewer',
      title: `Reviewer${round ? ` · Round ${round + 1}` : ' · 验收复核'}`,
      promptText: `原始用户任务：\n${taskBody}\n\nManager 计划：\n${manager}\n\nCoder 汇报：\n${coder}\n\n请检查是否满足目标。必须以 REVIEW: PASS 或 REVIEW: FAIL 开头。FAIL 时给具体返工清单。`,
    });
    reviewer = revRes.text;
    passed = /^REVIEW:\s*PASS/i.test(reviewer.trim());
    if (passed || round >= MAX_REVIEW_ROUNDS) break;

    coderRes = await runTeamStage({
      job,
      scope,
      role: 'Coder',
      title: `Coder · 第 ${round + 1} 次返工`,
      promptText: `原始用户任务：\n${taskBody}\n\nManager 计划：\n${manager}\n\n上次 Coder 汇报：\n${coder}\n\nReviewer 要求返工：\n${reviewer}\n\n请按返工清单继续执行修复/补充验证，然后汇报。`,
    });
    coder = coderRes.text;
  }

  await replyStaticCard(cardClient, job.messageId, {
    chatId: job.chatId,
    title: passed ? 'Team 任务完成' : 'Team 任务待关注',
    status: passed ? 'done' : 'warning',
    markdown: passed
      ? 'Reviewer 已通过验收，本轮 Team 工作流结束。'
      : '已达到返工轮次上限，Reviewer 仍未完全通过，请查看上方返工意见。',
  }, reply);

  jobRecord.status = passed ? 'passed' : 'needs_attention';
  jobRecord.finishedAt = nowIso();
  await saveState(state);
  await removeTyping(job.messageId);
}

async function help(job) {
  await replyStaticCard(cardClient, job.messageId, {
    chatId: job.chatId,
    title: 'Pi Feishu Agent 使用指南',
    status: 'info',
    markdown: [
      '支持**流式 Markdown 卡片**（含表格/代码块/工具折叠面板）、**话题回复**以及**图片与文件收发**（已与 Telegram 隔离）。',
      '',
      '| 指令 / 用法 | 作用 |',
      '|---|---|',
      '| 直接发消息 / 发截图 / 发文件 | 走常驻 Direct Agent 处理 |',
      '| `团队 <任务>` | 启动 Manager → Coder → Reviewer 自动协作 |',
      '| `/thread [on\\|off\\|isolate\\|shared]` | 查看或切换话题回复与话题上下文隔离 |',
      '| `/send <路径>` | 将电脑上的图片或文件直接发到当前聊天 |',
      '| `/status` | 查看连接、卡片模式、话题设置与 Agent 状态 |',
      '| `/model` | 查看当前会话实际生效的模型信息 |',
      '| `/abort` | 中止当前正在运行的 Agent |',
      '| `/reset` | 重启当前会话的常驻 Agent 池 |',
    ].join('\n'),
    footer: `卡片模式：${cardClient.effectiveMode()} · 话题回复：${cardClient.shouldReplyInThread(job.chatId) ? '开启' : '关闭'}`,
  }, reply);
}

async function status(job) {
  const state = await loadState();
  const scope = resolveSessionScope(job);
  const chatAgents = new Map(getChatAgents(job.chatId));
  const recent = (state.jobs || []).filter((item) => item.chatId === job.chatId).slice(0, 5);
  const directState = await chatAgents.get(agentKey(scope, 'Direct'))?.getState();
  const activeModel = directState?.model ? `${directState.model.provider}/${directState.model.id}` : modelLabel();
  const cardModeDesc = cardClient.effectiveMode() === 'cardkit'
    ? 'CardKit 原生流式卡片'
    : cardClient.effectiveMode() === 'patch'
      ? `Card 2.0 PATCH 卡片${cardClient.cardkitDisabledReason ? '（未开 cardkit:card:write，已自动降级）' : ''}`
      : 'post 富文本';
  const threadDesc = cardClient.threadUnsupportedChats.has(job.chatId)
    ? '当前会话不支持（已自动回退引用回复）'
    : `${cardClient.shouldReplyInThread(job.chatId) ? '已开启' : '已关闭'}（上下文模式：${effectiveThreadSessionMode()}）`;

  const lines = [
    `- **WebSocket**：已连接（${PLATFORM}）`,
    `- **卡片模式**：${cardModeDesc}`,
    `- **话题回复**：${threadDesc}`,
    `- **工作目录**：\`${CWD}\``,
    `- **当前模型**：\`${activeModel}\`${directState?.thinkingLevel ? ` (thinking: ${directState.thinkingLevel})` : ''}`,
    `- **队列**：${queue.filter((item) => item.chatId === job.chatId).length}${getChatAgents(job.chatId).some(([, a]) => a.current) ? ' + 执行中' : ''}`,
    `- **Agent 池**：${chatAgents.size ? [...chatAgents.entries()].map(([, a]) => a.status()).join(' / ') : '空闲（尚未启动）'}`,
  ];
  if (recent.length) {
    lines.push('', '**最近 Team 任务**：');
    for (const item of recent) lines.push(`- [${item.status}] ${compact(item.text, 60)}`);
  }

  await replyStaticCard(cardClient, job.messageId, {
    chatId: job.chatId,
    title: '运行状态',
    status: 'info',
    markdown: lines.join('\n'),
  }, reply);
}

async function handleThreadCommand(job, arg) {
  if (arg === 'on' || arg === 'auto') {
    config.reply_in_thread = arg === 'on' ? 'always' : 'auto';
    cardClient.replyInThreadMode = config.reply_in_thread;
    cardClient.threadUnsupportedChats.delete(job.chatId);
    await saveRuntimeConfig();
  } else if (arg === 'off') {
    config.reply_in_thread = 'never';
    cardClient.replyInThreadMode = 'never';
    await saveRuntimeConfig();
  } else if (arg === 'isolate') {
    config.thread_session = 'always';
    await saveRuntimeConfig();
  } else if (arg === 'shared') {
    config.thread_session = 'group';
    await saveRuntimeConfig();
  }

  await replyStaticCard(cardClient, job.messageId, {
    chatId: job.chatId,
    title: '话题回复设置',
    status: 'info',
    markdown: [
      `- **话题回复 (\`reply_in_thread\`)**：${cardClient.replyInThreadMode === 'never' ? '关闭' : `开启（${cardClient.replyInThreadMode}）`}`,
      `- **上下文隔离 (\`thread_session\`)**：\`${effectiveThreadSessionMode()}\`（\`group\`=群聊按话题隔离/私聊共享上下文；\`always\`=所有新消息独立开话题上下文）`,
      '',
      '可用：`/thread on`、`/thread off`、`/thread isolate`（每条新消息独立上下文）、`/thread shared`（私聊共享上下文）。',
    ].join('\n'),
  }, reply);
}

async function showModel(job) {
  const scope = resolveSessionScope(job);
  const direct = getAgent('Direct', scope);
  const state = await direct.getState();
  const activeModel = state?.model ? `${state.model.provider}/${state.model.id}` : modelLabel();
  await replyStaticCard(cardClient, job.messageId, {
    chatId: job.chatId,
    title: '当前模型状态',
    status: 'info',
    markdown: [
      `- **模型**：\`${activeModel}\``,
      `- **思考深度**：\`${state?.thinkingLevel || THINKING || 'default'}\``,
      `- **历史消息数**：${state?.messageCount ?? 0}`,
      `- **会话 ID**：\`${state?.sessionId || '未启动'}\``,
    ].join('\n'),
  }, reply);
}

async function handleSendCommand(job, filePath) {
  try {
    const sent = await sendLocalAttachment({
      openBaseUrl: OPEN_BASE_URL,
      getToken: tenantToken,
      replyToMessageId: job.messageId,
      filePath,
      cwd: CWD,
      kind: 'auto',
      replyInThread: cardClient.shouldReplyInThread(job.chatId),
      onThreadUnsupported: () => cardClient.markThreadUnsupported(job.chatId),
    });
    await replyStaticCard(cardClient, job.messageId, {
      chatId: job.chatId,
      title: '附件已发送',
      status: 'done',
      markdown: `已发送${sent.kind === 'image' ? '图片' : '文件'}：**${sent.fileName}**（${(sent.bytes / 1024).toFixed(1)} KB）`,
    }, reply);
  } catch (err) {
    await replyStaticCard(cardClient, job.messageId, {
      chatId: job.chatId,
      title: '发送附件失败',
      status: 'error',
      markdown: `${err.message || err}`,
    }, reply);
  }
}

async function handleJob(job) {
  const hasMedia = Boolean(job.parsed?.images?.length || job.parsed?.files?.length);
  const route = parseRoute(job.text, hasMedia);
  if (route.kind === 'help' || (!hasMedia && isGreeting(job.text))) return help(job);
  if (route.kind === 'status') return status(job);
  if (route.kind === 'thread') return handleThreadCommand(job, route.arg);
  if (route.kind === 'model') return showModel(job);
  if (route.kind === 'send') return handleSendCommand(job, route.path);
  if (route.kind === 'abort') {
    pendingDialogs.cancel(job.chatId, 'abort');
    await Promise.allSettled(getChatAgents(job.chatId).map(([, agent]) => agent.abort()));
    return replyStaticCard(cardClient, job.messageId, { chatId: job.chatId, title: '已发送中止信号', status: 'aborted', markdown: '已向当前会话运行中的 Agent 发送 abort。' }, reply);
  }
  if (route.kind === 'reset') {
    pendingDialogs.cancel(job.chatId, 'reset');
    for (const [key, agent] of getChatAgents(job.chatId)) {
      agent.stop('reset');
      agents.delete(key);
    }
    return replyStaticCard(cardClient, job.messageId, { chatId: job.chatId, title: '已重置会话', status: 'info', markdown: '已重启当前会话的常驻 Agent 池，下一条消息将开启全新上下文。' }, reply);
  }
  if (route.kind === 'team') return runTeam({ ...job, text: route.text });
  return runDirect({ ...job, text: route.text });
}

async function drain() {
  if (draining) return;
  draining = true;
  while (queue.length) {
    const job = queue.shift();
    try { await handleJob(job); }
    catch (e) {
      console.error('[job failed]', e);
      removeTyping(job.messageId);
      // runDirect / runTeam 自身已尽量在卡片中汇报错误；此处仅兜底未进入卡片层的异常
      if (!e?._reportedToCard) {
        try { await reply(job.messageId, `处理失败：${e.message || e}`, { chatId: job.chatId }); } catch (e2) { console.error('[reply failed]', e2); }
      }
    }
  }
  draining = false;
}

async function runDoctor() {
  const checks = [];
  const infos = [];
  checks.push(['config app_id', Boolean(config.app_id)]);
  checks.push(['config app_secret', Boolean(config.app_secret)]);
  checks.push(['platform domain', ['feishu', 'lark'].includes(PLATFORM) || Boolean(process.env.FEISHU_OPEN_BASE_URL), `${PLATFORM} — ${OPEN_BASE_URL}`]);
  const authorizedTargets = (config.allowed_chat_ids || []).length + (config.allowed_open_ids || []).length;
  checks.push([
    'access control',
    config.allow_all === true || authorizedTargets > 0 || Boolean(config.pairing_code),
    config.allow_all === true ? 'allow_all=true (not recommended)' : `${authorizedTargets} authorized target(s)`,
  ]);
  const piBin = spawnPiSync(['--version'], { encoding: 'utf8', timeout: 30000 });
  checks.push(['pi command', piBin.status === 0, piBin.stdout?.trim()]);
  checks.push(['node version', true, process.version]);
  if (piBin.status === 0) {
    const modelCheck = spawnPiSync([
      ...modelArgs(),
      '--no-tools',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '-p',
      'Reply exactly: OK',
    ], { encoding: 'utf8', timeout: 60_000, input: '' });
    checks.push([
      'pi model request',
      modelCheck.status === 0 && modelCheck.stdout.trim() === 'OK',
      modelCheck.status === 0 ? modelLabel() : (modelCheck.stderr || modelCheck.error?.message || '').trim(),
    ]);
  }
  let tokenOk = false;
  try {
    await tenantToken();
    tokenOk = true;
    checks.push(['feishu token', true]);
  } catch (e) {
    checks.push(['feishu token', false, e.message || String(e)]);
  }
  if (tokenOk) {
    try {
      const probeClient = new FeishuCardClient({ openBaseUrl: OPEN_BASE_URL, getToken: tenantToken, cardMode: CARD_MODE });
      const probe = await probeClient.probeCardKitCapability();
      infos.push([
        'feishu cardkit streaming',
        probe.supported,
        probe.supported ? '已开通 cardkit:card:write（启用原生打字机流式卡片）' : probe.detail,
      ]);
    } catch (e) {
      infos.push(['feishu cardkit streaming', false, e.message || String(e)]);
    }
  }
  try {
    await access(CONFIG_PATH);
    checks.push(['config file', true, CONFIG_PATH]);
  } catch {
    checks.push(['config file', false, CONFIG_PATH]);
  }
  console.log('pi-feishu-agent doctor');
  for (const [name, ok, detail] of checks) console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  for (const [name, ok, detail] of infos) console.log(`${ok ? '✓' : 'ℹ'} ${name}${detail ? ` — ${detail}` : ''}`);
  process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
}

async function runInit() {
  const current = await loadConfig();
  const rl = createInterface({ input, output });
  const ask = async (label, value = '', secret = false) => {
    const suffix = value ? ` [${secret ? '***' : value}]` : '';
    const answer = (await rl.question(`${label}${suffix}: `)).trim();
    return answer || value || '';
  };
  console.log('pi-feishu-agent init');
  console.log('Create a self-built Feishu/Lark app, enable bot, and choose Events & Callbacks → WebSocket long connection.');
  const next = {
    ...current,
    app_id: await ask('Feishu App ID', current.app_id),
    app_secret: await ask('Feishu App Secret', current.app_secret, true),
    verification_token: await ask('Verification Token (optional)', current.verification_token, true),
    encrypt_key: await ask('Encrypt Key (optional)', current.encrypt_key, true),
    reply_max_chars: Number(await ask('Max reply chars', String(current.reply_max_chars || MAX_REPLY_CHARS))) || MAX_REPLY_CHARS,
    allow_all: current.allow_all === true,
    allowed_chat_ids: current.allowed_chat_ids || [],
    allowed_open_ids: current.allowed_open_ids || [],
    pairing_code: current.pairing_code || newPairingCode(),
  };
  rl.close();
  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await chmod(CONFIG_PATH, 0o600);
  console.log(`✓ wrote ${CONFIG_PATH}`);
  console.log(`Pairing code: ${next.pairing_code}`);
  console.log(`Send this in an authorized Feishu chat: /pair ${next.pairing_code}`);
  config = next;
  await runDoctor();
}

function xmlEscape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function plistXml() {
  const env = {
    PATH: [...new Set(String(process.env.PATH || '').split(':').filter(Boolean))].join(':'),
    FEISHU_PI_CWD: CWD,
    FEISHU_DOMAIN: PLATFORM,
    FEISHU_OPEN_BASE_URL: process.env.FEISHU_OPEN_BASE_URL || '',
    FEISHU_PI_PROVIDER: PROVIDER,
    FEISHU_PI_MODEL: MODEL,
    FEISHU_PI_THINKING: THINKING,
    FEISHU_CARD_MODE: CARD_MODE,
  };
  const envXml = Object.entries(env).filter(([, value]) => value).map(([k, v]) => `\n    <key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>com.pi-feishu-agent</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>${xmlEscape(process.execPath)}</string>\n    <string>${xmlEscape(SCRIPT_PATH)}</string>\n  </array>\n  <key>WorkingDirectory</key><string>${xmlEscape(CWD)}</string>\n  <key>EnvironmentVariables</key><dict>${envXml}\n  </dict>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>StandardOutPath</key><string>/tmp/pi-feishu-ws.log</string>\n  <key>StandardErrorPath</key><string>/tmp/pi-feishu-ws.log</string>\n</dict>\n</plist>\n`;
}

async function installService() {
  await mkdir(dirname(PLIST_PATH), { recursive: true });
  await writeFile(PLIST_PATH, plistXml());
  spawnSync('launchctl', ['bootout', `gui/${process.getuid()}`, PLIST_PATH], { stdio: 'ignore' });
  const r = spawnSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, PLIST_PATH], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(r.stderr || r.stdout || 'launchctl bootstrap failed');
    process.exit(r.status || 1);
  }
  console.log(`✓ installed launchd service: ${PLIST_PATH}`);
  console.log('Logs: /tmp/pi-feishu-ws.log');
}

async function uninstallService() {
  spawnSync('launchctl', ['bootout', `gui/${process.getuid()}`, PLIST_PATH], { stdio: 'ignore' });
  await rm(PLIST_PATH, { force: true });
  console.log(`✓ removed launchd service: ${PLIST_PATH}`);
}

function printHelp() {
  console.log(`pi-feishu-agent\n\nUsage:\n  pi-feishu-agent                   Start Feishu WebSocket bridge\n  pi-feishu-agent init              Configure App ID / Secret\n  pi-feishu-agent doctor            Run config & capability checks\n  pi-feishu-agent pairing-code      Show the one-time chat pairing code\n  pi-feishu-agent install-service   Install macOS launchd user service\n  pi-feishu-agent uninstall-service Remove macOS launchd user service\n\nConfig: ${CONFIG_PATH}\nLogs:   ${join(DATA_DIR, 'service.log')}`);
}

config = await loadConfig();
const cmd = process.argv[2];
if (process.argv.includes('--help') || process.argv.includes('-h') || cmd === 'help') { printHelp(); process.exit(0); }
if (cmd === 'init') await runInit();
if (cmd === 'doctor' || process.argv.includes('--doctor')) await runDoctor();
if (cmd === 'pairing-code') {
  console.log(config.pairing_code || 'No pairing code. Run: pi-feishu-agent init');
  process.exit(config.pairing_code ? 0 : 1);
}
if (cmd === 'install-service') { await installService(); process.exit(0); }
if (cmd === 'uninstall-service') { await uninstallService(); process.exit(0); }
if (cmd && !['start'].includes(cmd)) { printHelp(); process.exit(1); }

if (!config.app_id || !config.app_secret) {
  console.error(`Missing config. Run: pi-feishu-agent init\nConfig path: ${CONFIG_PATH}`);
  process.exit(1);
}

cardClient = new FeishuCardClient({
  openBaseUrl: OPEN_BASE_URL,
  getToken: tenantToken,
  cardMode: CARD_MODE,
  replyInThreadMode: effectiveReplyInThreadMode(),
});

console.log('[config]', {
  app_id: config.app_id,
  app_secret: config.app_secret ? '***' : '',
  platform: PLATFORM,
  cwd: CWD,
  model: modelLabel(),
  card_mode: CARD_MODE,
  reply_in_thread: cardClient.replyInThreadMode,
  thread_session: effectiveThreadSessionMode(),
  mode: 'fast-rpc',
});

const dispatcher = new lark.EventDispatcher({
  verificationToken: config.verification_token || undefined,
  encryptKey: config.encrypt_key || undefined,
  loggerLevel: lark.LoggerLevel.info,
}).register({
  'im.message.receive_v1': async (data) => {
    console.log('[event]', data?.event_type, data?.message?.message_id, data?.message?.message_type, data?.message?.chat_type || '', data?.message?.thread_id ? `thread=${data.message.thread_id}` : '');
    const messageId = data?.message?.message_id;
    const chatId = data?.message?.chat_id;
    const chatType = String(data?.message?.chat_type || '');
    const threadId = String(data?.message?.thread_id || '');
    const rootId = String(data?.message?.root_id || '');
    const senderIds = Object.values(data?.sender?.sender_id || {}).filter(Boolean);
    const parsed = parseInboundMessage(data);
    if (!messageId) { console.log('[ignored:no-id]'); return; }
    if (seen.has(messageId)) { console.log('[duplicate]', messageId); return; }
    seen.add(messageId); if (seen.size > 500) seen.clear();

    const text = parsed.text;
    const hasMedia = Boolean(parsed.images.length || parsed.files.length);

    const pair = text.match(/^\/pair\s+([a-z0-9-]+)$/i);
    if (pair && config.pairing_code && pair[1] === config.pairing_code) {
      config.allowed_chat_ids = [...new Set([...(config.allowed_chat_ids || []), chatId].filter(Boolean))];
      config.pairing_code = newPairingCode();
      await saveRuntimeConfig();
      await replyStaticCard(cardClient, messageId, {
        chatId,
        title: '配对成功',
        status: 'done',
        markdown: '当前飞书会话已授权，现在可以直接发消息、截图或文件指挥 Pi Agent（发送 `/help` 查看指令）。',
      }, reply);
      console.log('[paired]', chatId);
      return;
    }

    const authorized = config.allow_all === true
      || (chatId && (config.allowed_chat_ids || []).includes(chatId))
      || senderIds.some((id) => (config.allowed_open_ids || []).includes(id));
    if (!authorized) {
      console.warn('[unauthorized]', { chatId, senderIds });
      await reply(messageId, `⛔ 当前会话未授权。请在电脑上执行：\npowershell -File launcher/feishu.ps1 pairing-code\n然后在这里发送：/pair <配对码>`, { chatId });
      return;
    }

    if (parsed.unsupported || (!text && !hasMedia)) {
      console.log('[ignored:unsupported]', { messageId, type: parsed.messageType });
      await replyStaticCard(cardClient, messageId, {
        chatId,
        title: '暂不支持的消息类型',
        status: 'warning',
        markdown: `收到类型为 \`${parsed.messageType || 'unknown'}\` 的消息，目前支持**文本、图片、文件、图文富文本（post）及音视频附件**。`,
      }, reply);
      return;
    }

    console.log('[feishu]', messageId, parsed.messageType, LOG_CONTENT ? text.slice(0, 500) : `${text.length} chars`, hasMedia ? `images=${parsed.images.length} files=${parsed.files.length}` : '');
    const job = { messageId, chatId, chatType, threadId, rootId, text, parsed, receivedAt: Date.now() };
    const route = parseRoute(text, hasMedia);

    // 若当前会话正挂起扩展确认弹窗（如删除确认），优先消费用户回复，不入任务队列
    if (!hasMedia && pendingDialogs.has(chatId) && !['abort', 'reset', 'status'].includes(route.kind)) {
      const handled = pendingDialogs.handleUserReply(chatId, text);
      if (handled.handled) {
        await replyStaticCard(cardClient, messageId, {
          chatId,
          title: handled.matched ? (handled.approved ? '已确认' : '已拦截') : '等待确认回复',
          status: handled.matched ? (handled.approved ? 'done' : 'aborted') : 'warning',
          markdown: handled.matched ? handled.ack : handled.hint,
        }, reply).catch((err) => console.error('[dialog ack failed]', err.message));
        return;
      }
    }

    if (!hasMedia && (isGreeting(text) || ['help', 'status', 'thread', 'model', 'abort', 'reset', 'send'].includes(route.kind))) {
      handleJob(job).catch(async (e) => {
        console.error('[control command failed]', e);
        try { await reply(messageId, `处理失败：${e.message || e}`, { chatId }); } catch (e2) { console.error('[reply failed]', e2); }
      });
      return;
    }
    queue.push(job);
    drain();
  },
});

const wsClient = new lark.WSClient({
  appId: config.app_id,
  appSecret: config.app_secret,
  domain: WS_DOMAIN,
  loggerLevel: lark.LoggerLevel.info,
  autoReconnect: true,
  onReady: () => console.log('[ws] ready/connected'),
  onError: (err) => console.error('[ws] error', err),
  onReconnecting: () => console.log('[ws] reconnecting'),
  onReconnected: () => console.log('[ws] reconnected'),
  handshakeTimeoutMs: 15000,
});

await wsClient.start({ eventDispatcher: dispatcher });
console.log('[ws] start returned; status=', wsClient.getConnectionStatus?.());

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[signal]', signal);
  for (const a of agents.values()) a.stop();
  try { wsClient.close?.({ force: true }); } catch {}
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// Windows 监督器通过 Node IPC 发送优雅停机指令，确保清理所有常驻 Pi RPC 子进程
process.on('message', (msg) => {
  if (msg && typeof msg === 'object' && msg.type === 'shutdown') {
    shutdown('IPC_SHUTDOWN');
  }
});
