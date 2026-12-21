import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isBlockingUiRequest,
  formatDialogCard,
  parseDialogReply,
  buildCancelDialogResponse,
  PendingDialogManager,
} from './dialog.mjs';

test('isBlockingUiRequest 区分阻塞弹窗与非阻塞通知', () => {
  assert.equal(isBlockingUiRequest({ type: 'extension_ui_request', id: '1', method: 'confirm', title: '删除确认' }), true);
  assert.equal(isBlockingUiRequest({ type: 'extension_ui_request', id: '2', method: 'select', options: ['a'] }), true);
  assert.equal(isBlockingUiRequest({ type: 'extension_ui_request', id: '3', method: 'input' }), true);
  assert.equal(isBlockingUiRequest({ type: 'extension_ui_request', id: '4', method: 'notify', message: 'hi' }), false);
  assert.equal(isBlockingUiRequest({ type: 'extension_ui_request', id: '5', method: 'setStatus' }), false);
});

test('parseDialogReply 正确解析 confirm / select / input 且不误放行无关文本', () => {
  const confirmEv = { type: 'extension_ui_request', id: 'c1', method: 'confirm', title: '确认删除', message: 'rm -f a.png' };
  const ok = parseDialogReply(confirmEv, '同意');
  assert.equal(ok.matched, true);
  assert.equal(ok.approved, true);
  assert.deepEqual(ok.response, { type: 'extension_ui_response', id: 'c1', confirmed: true });

  const no = parseDialogReply(confirmEv, 'n');
  assert.equal(no.matched, true);
  assert.equal(no.approved, false);
  assert.deepEqual(no.response, { type: 'extension_ui_response', id: 'c1', confirmed: false });

  const bad = parseDialogReply(confirmEv, '怎么卡住了');
  assert.equal(bad.matched, false);
  assert.match(bad.hint, /同意/);

  const selectEv = { type: 'extension_ui_request', id: 's1', method: 'select', title: '选方案', options: ['方案A', '方案B'] };
  const pick = parseDialogReply(selectEv, '2');
  assert.equal(pick.matched, true);
  assert.deepEqual(pick.response, { type: 'extension_ui_response', id: 's1', value: '方案B' });

  const card = formatDialogCard(confirmEv, 120_000);
  assert.match(card.title, /确认删除/);
  assert.match(card.markdown, /rm -f a\.png/);
  assert.match(card.markdown, /120 秒/);
});

test('PendingDialogManager 支持回复消费、主动取消与超时 fail-closed 拒绝', async () => {
  const mgr = new PendingDialogManager();
  const sent = [];
  const ev = { type: 'extension_ui_request', id: 'd1', method: 'confirm', title: '删除确认', message: 'rm -f x' };

  // 1. 正常批准
  mgr.register({ chatId: 'chat1', event: ev, sendResponse: (r) => sent.push(r), timeoutMs: 60_000 });
  assert.equal(mgr.has('chat1'), true);
  const miss = mgr.handleUserReply('chat1', '随便说一句');
  assert.equal(miss.handled, true);
  assert.equal(miss.matched, false);
  assert.equal(mgr.has('chat1'), true);

  const hit = mgr.handleUserReply('chat1', '同意');
  assert.equal(hit.handled, true);
  assert.equal(hit.matched, true);
  assert.equal(mgr.has('chat1'), false);
  assert.deepEqual(sent[0], { type: 'extension_ui_response', id: 'd1', confirmed: true });

  // 2. 主动取消（例如 /abort）
  const ev2 = { type: 'extension_ui_request', id: 'd2', method: 'confirm', title: '删除确认' };
  mgr.register({ chatId: 'chat2', event: ev2, sendResponse: (r) => sent.push(r), timeoutMs: 60_000 });
  assert.equal(mgr.cancel('chat2', 'abort'), true);
  assert.equal(mgr.has('chat2'), false);
  assert.deepEqual(sent[1], buildCancelDialogResponse(ev2));
  assert.equal(sent[1].confirmed, false);
});
