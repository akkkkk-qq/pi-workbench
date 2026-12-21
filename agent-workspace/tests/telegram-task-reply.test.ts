import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBlockedTaskReply } from '../src/telegram-task-reply.ts';

const update = (text: string, source = '✋ 任务 #42 在 coder 等待输入。') => ({
  message: { text, from: { id: 100 }, chat: { id: 100, type: 'private' },
    reply_to_message: { text: source, from: { id: 200 } } },
});

test('a direct reply to the bot blocked notice identifies the task', () => {
  assert.deepEqual(parseBlockedTaskReply(update('继续修改'), 100, 200),
    { taskId: 42, text: '继续修改', chatId: 100 });
});

test('unrelated, forged, and command messages retain normal Telegram routing', () => {
  assert.equal(parseBlockedTaskReply(update('/cancel 42'), 100, 200), undefined);
  assert.equal(parseBlockedTaskReply(update('继续', '普通回复'), 100, 200), undefined);
  assert.equal(parseBlockedTaskReply(update('继续'), 101, 200), undefined);
  assert.equal(parseBlockedTaskReply(update('继续'), 100, 201), undefined);
});
