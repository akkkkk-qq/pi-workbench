/**
 * 任务文件：主 Agent 在派活前写下的自包含任务包。
 *
 * 它只描述任务本身（背景、范围、产物、验收标准、项目目录、已确认事实与未确定事项），
 * 不接受任意命令、环境变量或凭据，也不能替代执行、验收或投递证据。
 *
 * 同一个 `task_id` + 同一份规范化内容表示同一次委托：任务文件哈希与目标在同一个事务里
 * 保存，所以 CLI 回执丢失、主 Pi 重启、任务取消或已经送达都不会因此再派一次；
 * 改了同一 ID 的正文则直接拒绝，需求变化走既有补充与验收标准协议。
 */
import {isAbsolute, parse, resolve} from 'node:path';
import {homedir} from 'node:os';
import {createHash} from 'node:crypto';
import type {PageDelivery} from './page-publication.ts';

export interface TaskFile {
  task_id: string;
  title: string;
  instruction: string;
  /** 项目绝对目录；代码任务在这里按 base_ref 建立独立 Git worktree。 */
  workspace: string;
  acceptance: Array<{text: string; method: string}>;
  review_strategy: 'main-pi-review';
  review_reason?: string;
  max_reworks: number;
  /** 单轮等待上限，用于 Herdr 提交超时与运行预算提示，不代表模型一定会用完。 */
  timeout_seconds: number;
  delivery_file_name: string;
  /**
   * 报告类任务默认按页面链接交付；这里只写已获本地授权的目的地与访问范围。
   * 渠道是否存在由登记时的 pageDestination 核对，缺配置就明确失败，不静默降级。
   */
  page_delivery?: PageDelivery;
  /** Git 隔离基线提交；源目录有未提交改动时必须明确给出。 */
  base_ref?: string;
  /** 复用/新建的 Herdr Agent 名称；缺省由 task_id 派生，保证重试命中同一会话。 */
  agent_name?: string;
  worker_kind?: 'codex' | 'claude';
}

const ALLOWED = ['task_id', 'title', 'instruction', 'workspace', 'acceptance', 'review_strategy', 'review_reason',
  'max_reworks', 'timeout_seconds', 'delivery_file_name', 'page_delivery', 'base_ref', 'agent_name', 'worker_kind'] as const;

/** 由 task_id 派生的稳定 Agent 名：Herdr 只接受小写字母、数字、横线与下划线。 */
export function derivedAgentName(taskId: string): string {
  const slug = taskId.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 24) || 'task';
  return `wp-${slug}`.slice(0, 32);
}

export function parseTaskFile(value: unknown): TaskFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('任务文件须为 JSON 对象');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !(ALLOWED as readonly string[]).includes(key))) {
    throw Error(`任务文件含未知字段；允许的字段：${ALLOWED.join(', ')}`);
  }
  const text = (key: string, fallback?: string): string => {
    const raw = input[key] ?? fallback;
    if (typeof raw !== 'string' || !raw.trim()) throw Error(`任务文件缺少有效 ${key}`);
    return raw.trim();
  };
  const integer = (key: string, fallback: number, min: number, max: number): number => {
    const raw = input[key] ?? fallback;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) throw Error(`${key} 必须在 ${min}–${max} 之间`);
    return raw;
  };
  const task_id = text('task_id');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/u.test(task_id)) throw Error('task_id 须为 1–100 位字母、数字、横线或下划线');
  const workspace = text('workspace');
  if (!isAbsolute(workspace) || resolve(workspace) === parse(resolve(workspace)).root ||
    resolve(workspace).toLowerCase() === resolve(homedir()).toLowerCase()) throw Error('workspace 须为具体项目绝对目录');
  if (!Array.isArray(input.acceptance) || !input.acceptance.length) throw Error('任务须有可核对的验收标准');
  const acceptance = input.acceptance.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
      Object.keys(item as Record<string, unknown>).some(key => !['text', 'method'].includes(key))) {
      throw Error('每条 acceptance 只能包含 text 和 method');
    }
    const row = item as {text?: unknown; method?: unknown};
    if (typeof row.text !== 'string' || !row.text.trim() || typeof row.method !== 'string' || !row.method.trim()) {
      throw Error('每条 acceptance 须包含非空 text 和 method');
    }
    return {text: row.text.trim(), method: row.method.trim()};
  });
  const review_strategy = text('review_strategy', 'main-pi-review');
  if (review_strategy !== 'main-pi-review') throw Error('review_strategy 仅支持 main-pi-review：验收统一由主 Agent 完成');
  // 保留已有主验收任务包的理由字段及序列化位置，避免重试时改变已固定的哈希。
  const review_reason = input.review_reason === undefined ? undefined : text('review_reason');
  const file = text('delivery_file_name', 'report.html');
  if (file === '.' || file === '..' || /[\\/\u0000-\u001f]/u.test(file)) throw Error('delivery_file_name 须为单个文件名');
  // 页面渠道只传最终 HTML：正文由执行者转换，投递器不重写。字段形状在此收紧，
  // 避免到 createGoal 才报一个与任务文件无关的错误。
  let page_delivery: PageDelivery | undefined;
  if (input.page_delivery !== undefined) {
    const raw = input.page_delivery;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('page_delivery 须为对象');
    const row = raw as Record<string, unknown>;
    if (Object.keys(row).some(key => !['destination', 'visibility'].includes(key))) {
      throw Error('page_delivery 只能包含 destination 和 visibility');
    }
    if (typeof row.destination !== 'string' || !row.destination.trim()) throw Error('page_delivery.destination 须为非空字符串');
    if (row.visibility !== 'private' && row.visibility !== 'public') throw Error('page_delivery.visibility 须为 private 或 public');
    if (!file.toLowerCase().endsWith('.html')) throw Error('页面交付须使用 .html 交付文件名');
    page_delivery = {destination: row.destination.trim(), visibility: row.visibility};
  }
  const base_ref = input.base_ref === undefined ? undefined : text('base_ref');
  if (base_ref?.startsWith('-')) throw Error('base_ref 不能作为 Git 选项');
  const worker_kind = input.worker_kind;
  if (worker_kind !== undefined && worker_kind !== 'codex' && worker_kind !== 'claude') throw Error('worker_kind 须为 codex 或 claude');
  const agent_name = input.agent_name === undefined ? undefined : text('agent_name');
  if (agent_name && !/^[a-z][a-z0-9_-]{0,31}$/u.test(agent_name)) throw Error('agent_name 须为小写字母开头、最长 32 位的 Herdr Agent 名');
  return {
    task_id, title: text('title'), instruction: text('instruction'), workspace: resolve(workspace), acceptance,
    review_strategy: review_strategy as TaskFile['review_strategy'], ...(review_reason ? {review_reason} : {}),
    max_reworks: integer('max_reworks', 2, 0, 5), timeout_seconds: integer('timeout_seconds', 900, 60, 1800),
    delivery_file_name: file, ...(page_delivery ? {page_delivery} : {}),
    ...(base_ref ? {base_ref} : {}), ...(agent_name ? {agent_name} : {}), ...(worker_kind ? {worker_kind} : {}),
  };
}

/** 规范化内容哈希：同一次委托的重试必须得到同一个值。 */
export const taskFileHash = (spec: TaskFile): string => createHash('sha256').update(JSON.stringify(spec)).digest('hex');
