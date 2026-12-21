import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerTelegramUpdateHandler } from '@llblab/pi-telegram/updates';
import { sendTelegramView } from '@llblab/pi-telegram/delivery';
import type { TaskCoordinator } from './tasks.ts';

export function parseBlockedTaskReply(update: unknown, allowedUserId: number, botId: number):
  { taskId: number; text: string; chatId: number } | undefined {
  if (!update || typeof update !== 'object') return undefined;
  const message = (update as { message?: unknown }).message;
  if (!message || typeof message !== 'object') return undefined;
  const data = message as { text?: unknown; from?: { id?: unknown }; chat?: { id?: unknown; type?: unknown };
    reply_to_message?: { text?: unknown; from?: { id?: unknown } } };
  if (data.from?.id !== allowedUserId || data.chat?.id !== allowedUserId || data.chat.type !== 'private') return undefined;
  if (typeof data.text !== 'string' || !data.text.trim() || data.text.trimStart().startsWith('/')) return undefined;
  if (data.reply_to_message?.from?.id !== botId || typeof data.reply_to_message.text !== 'string') return undefined;
  const match = data.reply_to_message.text.match(/^✋ 任务 #(\d+) 在 /u);
  if (!match) return undefined;
  return { taskId: Number(match[1]), text: data.text, chatId: allowedUserId };
}

export function registerBlockedTaskReplies(agentDir: string, tasks: TaskCoordinator,
  onError: (message: string) => void): () => void {
  let identity: { allowedUserId: number; botId: number };
  try {
    const config = JSON.parse(readFileSync(join(agentDir, 'telegram.json'), 'utf8')) as {
      profiles?: { default?: { allowedUserId?: number; botId?: number } };
    };
    const profile = config.profiles?.default;
    if (!Number.isSafeInteger(profile?.allowedUserId) || !Number.isSafeInteger(profile?.botId)) return () => {};
    identity = { allowedUserId: profile!.allowedUserId!, botId: profile!.botId! };
  } catch { return () => {}; }
  return registerTelegramUpdateHandler(async update => {
    const reply = parseBlockedTaskReply(update, identity.allowedUserId, identity.botId);
    if (!reply) return 'pass';
    let result: string;
    try {
      await tasks.reply(reply.taskId, reply.text);
      result = `已将回复交给任务 #${reply.taskId}，Agent 继续工作。`;
    } catch (error) {
      result = `任务 #${reply.taskId} 未收到回复：${error instanceof Error ? error.message : String(error)}`;
    }
    try {
      const sent = await sendTelegramView({ text: result, parseMode: 'plain' },
        { scope: { kind: 'target', target: { chatId: reply.chatId } } });
      if (!sent.ok) onError('任务回复结果未能投递到 Telegram');
    } catch { onError('任务回复结果未能投递到 Telegram'); }
    return 'consume';
  });
}
