// Read-only workbench preflight. Every check only reads configuration, the
// filesystem, the shared SQLite state, or the Herdr CLI: /doctor never writes,
// sends, or launches a worker, so it is safe to run at any time.
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { registerTelegramCommand } from '@llblab/pi-telegram/commands';
import { resolvePiCli } from './evidence-runner.ts';

export type DoctorStatus = 'ok' | 'warn' | 'fail';
export interface DoctorCheck { id: string; label: string; status: DoctorStatus; detail: string; }
export interface DoctorReport { status: DoctorStatus; checks: DoctorCheck[]; }

export interface FeishuDoctorSource {
  configured: boolean;
  mode: 'off' | 'embedded';
  connected?: boolean;
  conflict?: boolean;
  detail?: string;
}

/** Everything the checks read. Injected so tests never touch the real machine. */
export interface DoctorSources {
  /** Throws when no Pi CLI can be resolved. */
  resolveCli: () => string;
  /** model 为命令显式覆盖；inherited 只展示全局 Pi 默认，不代替 Pi 的项目设置解析。 */
  workerModel: () => { model?: string; inherited?: string };
  agentDir: string;
  dbPath: string;
  goalStateRoot: string;
  goalWorkspaceRoot: string;
  telegram: () => { configured: boolean; polling?: boolean; detail?: string };
  /** 可选飞书只读状态源；缺省时严格维持原有 8 项检查。 */
  feishu?: () => FeishuDoctorSource;
  herdr: () => Promise<string>;
}

const writable = (path: string): boolean => {
  for (let current = path; ; current = dirname(current)) {
    try { accessSync(current, constants.W_OK | constants.R_OK); return statSync(current).isDirectory(); } catch { /* climb to the nearest existing parent */ }
    if (dirname(current) === current) return false;
  }
};

const overall = (checks: DoctorCheck[]): DoctorStatus =>
  checks.some(check => check.status === 'fail') ? 'fail' : checks.some(check => check.status === 'warn') ? 'warn' : 'ok';

async function check(id: string, label: string, body: () => string | Promise<string>): Promise<DoctorCheck> {
  try {
    const detail = await body();
    return { id, label, status: detail.startsWith('WARN ') ? 'warn' : 'ok', detail: detail.replace(/^WARN /, '') };
  } catch (error) {
    return { id, label, status: 'fail', detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function runDoctor(sources: DoctorSources, open: (path: string) => DatabaseSync = path => new DatabaseSync(path, { readOnly: true })): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  checks.push(await check('runtime', 'Pi 运行时', () => sources.resolveCli()));
  checks.push(await check('worker-model', 'worker 模型', () => {
    const { model, inherited } = sources.workerModel();
    if (model) return `启动命令 --model ${model}`;
    return `由 Pi 原生配置选择${inherited ? `；全局默认 ${inherited}` : '；未读取到全局默认'}。任务目录的 Pi 项目设置和显式 --model 按 Pi 原生规则生效；此项未验证模型认证或额度。`;
  }));
  checks.push(await check('agent-dir', 'Pi agent 目录可写', () => {
    if (!writable(sources.agentDir)) throw Error(`不可写：${sources.agentDir}`);
    return sources.agentDir;
  }));
  checks.push(await check('goal-state', 'goal 收据目录可写', () => {
    if (!writable(sources.goalStateRoot)) throw Error(`不可写：${sources.goalStateRoot}`);
    return sources.goalStateRoot;
  }));
  checks.push(await check('goal-workspace', '目标工作区可写', () => {
    if (!writable(sources.goalWorkspaceRoot)) throw Error(`不可写：${sources.goalWorkspaceRoot}`);
    return sources.goalWorkspaceRoot;
  }));
  checks.push(await check('sqlite', '共享数据库', () => {
    const size = statSync(sources.dbPath).size;
    const db = open(sources.dbPath);
    try {
      const mode = String((db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)?.journal_mode ?? 'unknown');
      const { count } = db.prepare('SELECT COUNT(*) AS count FROM delivery_goals').get() as { count: number };
      if (mode !== 'wal') return `WARN journal_mode=${mode}（多进程共享需要 WAL），目标 ${count} 条，${size}B`;
      return `WAL，目标 ${count} 条，${size}B`;
    } finally { db.close(); }
  }));
  checks.push(await check('telegram', 'Telegram 投递', () => {
    const { configured, polling, detail } = sources.telegram();
    if (!configured) throw Error(detail ?? '缺少 botToken 或 allowedUserId');
    return polling === false ? 'WARN 配置就绪，但桥接当前未轮询（Pi 未持有 Telegram）' : '配置就绪，桥接在轮询';
  }));
  checks.push(await check('herdr', 'Herdr 可达', () => sources.herdr()));
  if (sources.feishu) {
    const readFeishu = sources.feishu;
    checks.push(await check('feishu', '飞书通道', () => {
      const { configured, mode, connected, conflict, detail } = readFeishu();
      if (conflict) throw Error(detail ?? '检测到独立飞书守护器与内嵌模式冲突（不可双抢同一 app_id）');
      if (mode === 'off') return detail ?? (configured ? '已配置，当前 mode=off（未启用内嵌通道）' : '未启用（mode=off）');
      if (!configured) throw Error(detail ?? '内嵌飞书已启用，但缺少 appId/appSecret 或配置不可读');
      if (connected === false) return `WARN ${detail ?? '内嵌飞书已配置，但长连接当前未连通'}`;
      return detail ?? (connected === true ? '内嵌飞书配置就绪，长连接在线' : '内嵌飞书配置就绪（连接态未验证）');
    }));
  }
  return { status: overall(checks), checks };
}

const ICON: Record<DoctorStatus, string> = { ok: '✅', warn: '⚠️', fail: '⛔' };
const HEADLINE: Record<DoctorStatus, string> = { ok: '可用', warn: '可用但有风险', fail: '不可用' };

export function formatDoctor(report: DoctorReport): string {
  return [`🩺 工作台预检 · ${HEADLINE[report.status]}`,
    ...report.checks.map(check => `${ICON[check.status]} ${check.label}：${check.detail}`)].join('\n');
}

export interface DoctorCommandOptions {
  name: string;
  sources: () => DoctorSources;
  onError?: (message: string) => void;
}

export function registerDoctorCommand(options: DoctorCommandOptions): () => void {
  return registerTelegramCommand({
    name: options.name, emoji: '🩺', description: '工作台预检（只读）', showInMenu: true, order: 2,
    async handler(ctx) {
      let text: string;
      try { text = formatDoctor(await runDoctor(options.sources())); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options.onError?.(message);
        text = `🩺 工作台预检 · 无法完成\n⛔ ${message}`;
      }
      await ctx.reply(text);
    },
  });
}

/** Reads `telegram.json` and the bridge state file; never sends anything. */
export function readTelegramStatus(agentDir: string): { configured: boolean; polling?: boolean; detail?: string } {
  let token: unknown, allowed: unknown;
  try {
    const config = JSON.parse(readFileSync(join(agentDir, 'telegram.json'), 'utf8')) as { profiles?: Record<string, { botToken?: unknown; allowedUserId?: unknown }> };
    const profile = Object.values(config.profiles ?? {})[0];
    token = profile?.botToken; allowed = profile?.allowedUserId;
  } catch { return { configured: false, detail: '读不到 telegram.json' }; }
  if (typeof token !== 'string' || !token || !allowed) return { configured: false, detail: '缺少 botToken 或 allowedUserId' };
  try {
    const state = JSON.parse(readFileSync(join(agentDir, 'tmp', 'telegram', 'state.json'), 'utf8')) as { runtime?: { pollingActive?: boolean } };
    return { configured: true, polling: state.runtime?.pollingActive === true };
  } catch { return { configured: true }; }
}

/** The model the CLI would pick on its own, for reporting what an unfixed worker inherits. */
export function readInheritedModel(agentDir: string): string | undefined {
  try {
    const settings = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8')) as { defaultProvider?: unknown; defaultModel?: unknown };
    return typeof settings.defaultProvider === 'string' && typeof settings.defaultModel === 'string'
      ? `${settings.defaultProvider}/${settings.defaultModel}` : undefined;
  } catch { return undefined; }
}
