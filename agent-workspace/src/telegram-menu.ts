import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKBENCH_MENU = [
  { command: 'start', description: '开始使用工作台' },
  { command: 'goal', description: '交代一个可验收的任务' },
  { command: 'workbench', description: '查看工作台总览' },
  { command: 'work', description: '查看最近任务' },
  { command: 'blocked', description: '查看需要我处理的任务' },
  { command: 'density', description: '调整消息详细程度' },
] as const;

type MenuFetch = typeof fetch;

/** Only the main Pi owns the bot-wide menu. Never include the token in errors. */
export async function syncWorkbenchMenu(agentDir: string, request: MenuFetch = fetch): Promise<void> {
  const config = JSON.parse(readFileSync(join(agentDir, 'telegram.json'), 'utf8')) as {
    profiles?: { default?: { botToken?: string } };
  };
  const token = config.profiles?.default?.botToken;
  if (!token) throw new Error('Telegram bot token is unavailable');
  const endpoint = `https://api.telegram.org/bot${token}/`;
  const matches = async () => {
    const response = await request(`${endpoint}getMyCommands`);
    const body = await response.json() as { ok?: boolean; result?: Array<{ command?: string }> };
    if (!response.ok || !body.ok) throw new Error('Telegram menu query failed');
    return body.result?.map(item => item.command).join(',') === WORKBENCH_MENU.map(item => item.command).join(',');
  };
  if (await matches()) return;
  const response = await request(`${endpoint}setMyCommands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commands: WORKBENCH_MENU }),
  });
  if (!response.ok || !(await response.json() as { ok?: boolean }).ok) throw new Error('Telegram rejected the workbench menu');
  if (!(await matches())) throw new Error('Telegram menu verification failed');
}

export function startWorkbenchMenuSync(agentDir: string, onStatus: (message: string) => void,
  request: MenuFetch = fetch, periodMs = 60_000): () => void {
  let stopped = false;
  let pending = false;
  let failed = false;
  const run = async () => {
    if (stopped || pending) return;
    pending = true;
    try {
      try { await syncWorkbenchMenu(agentDir, request); }
      catch { await syncWorkbenchMenu(agentDir, request); }
      if (failed && !stopped) onStatus('Telegram 菜单同步已恢复');
      failed = false;
    } catch {
      if (!failed && !stopped) onStatus('Telegram 菜单同步连续两次失败；将在下轮自动重试');
      failed = true;
    }
    finally { pending = false; }
  };
  void run();
  const timer = setInterval(() => void run(), periodMs);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
