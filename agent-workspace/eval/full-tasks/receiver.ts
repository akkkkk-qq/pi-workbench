import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeliveryProtocol } from '../../src/delivery-protocol.ts';
import { GoalEvents } from '../../src/goal-events.ts';
import { deliverGoal } from '../../src/goal-delivery.ts';

interface Receipt { messageId: number; name: string; size: number; sha256: string; chatId: number }

export function makeReceiver(root: string, protocol: DeliveryProtocol) {
  const inbox = join(root, 'inbox');
  mkdirSync(inbox, { recursive: true });
  const db = join(root, 'state.db');
  const events = new GoalEvents(db);
  const chatId = 123;
  writeFileSync(join(root, 'telegram.json'), JSON.stringify({profiles: {default: {botToken: 'fixture', allowedUserId: chatId}}}));
  function receipts(): Receipt[] {
    return readdirSync(inbox).filter(name => /^\d+$/.test(name)).sort((a,b) => Number(a)-Number(b)).map(name =>
      JSON.parse(readFileSync(join(inbox, name, 'receipt.json'), 'utf8')) as Receipt);
  }
  return {
    get received() { return receipts(); },
    close() { events.close(); },
    deliver(goalId: string) {
      return deliverGoal({delivery: protocol, goalEvents: events, transport: {agentDir: root, publicationDb: db,
        async sendText() { throw Error('本场景只接收附件'); },
        async fetch(url, init) {
          if (String(url) !== 'https://api.telegram.org/botfixture/sendDocument' || !(init?.body instanceof FormData)) throw Error('模拟接收端拒绝此请求');
          const file = init.body.get('document');
          if (!(file instanceof File) || init.body.get('chat_id') !== String(chatId)) throw Error('附件或接收方不匹配');
          const bytes = Buffer.from(await file.arrayBuffer());
          const messageId = receipts().length + 1;
          const dir = join(inbox, String(messageId));
          mkdirSync(dir);
          const receipt: Receipt = { messageId, chatId, name: file.name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
          writeFileSync(join(dir, 'attachment.bin'), bytes);
          writeFileSync(join(dir, 'receipt.json'), JSON.stringify(receipt, null, 2));
          return Response.json({ok: true, result: {message_id: messageId, chat: {id: chatId}, document: {file_name: file.name, file_size: bytes.length}}});
        },
      }}, goalId);
    },
  };
}
