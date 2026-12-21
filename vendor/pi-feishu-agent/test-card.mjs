import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CARD_MAX_JSON_BYTES,
  buildCardJson,
  FeishuCardClient,
  FeishuCardStream,
  replyStaticCard,
} from './card.mjs';
import { utf8ByteLength } from './render.mjs';

function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test('buildCardJson 生成合法 Card JSON 2.0，保留表格与折叠工具面板并受 26KB 上限保护', () => {
  const tableMd = '| 项目 | 状态 |\n|---|---|\n| 卡片 | ✅ |\n\n```js\nconsole.log(1);\n```';
  const card = buildCardJson({
    title: 'Direct Agent · 已完成',
    status: 'done',
    markdown: tableMd,
    tools: [
      { name: 'read', detail: 'index.ts', status: 'done', durationMs: 120 },
      { name: 'bash', detail: 'npm test', status: 'error', durationMs: 2400 },
    ],
    footer: '耗时 2.5s · 工具 2 次',
  });

  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.header.template, 'green');
  const panel = card.body.elements.find((e) => e.tag === 'collapsible_panel');
  assert.ok(panel);
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.tag, 'plain_text');
  assert.match(panel.elements[0].content, /`read`/);
  assert.match(panel.elements[0].content, /`bash`/);
  const mdEl = card.body.elements.find((e) => e.tag === 'markdown');
  assert.equal(mdEl.content, tableMd);

  // 回归校验：Card 2.0 规定 text_size / text_color 必须在 div.text 内，不能放在 div 根层（否则飞书报 200621）
  const footerDiv = card.body.elements.find((e) => e.tag === 'div');
  assert.ok(footerDiv);
  assert.equal(footerDiv.text_color, undefined);
  assert.equal(footerDiv.text_size, undefined);
  assert.equal(footerDiv.text.text_color, 'grey');
  assert.equal(footerDiv.text.text_size, 'notation');

  // 超大内容必须自动裁切到安全字节上限以内
  const huge = buildCardJson({
    title: '超大卡片',
    status: 'done',
    markdown: '中'.repeat(20000),
    tools: Array.from({ length: 30 }, (_, i) => ({ name: `tool_${i}`, detail: 'x'.repeat(50), status: 'done', durationMs: 10 })),
  });
  assert.ok(utf8ByteLength(JSON.stringify(huge)) <= CARD_MAX_JSON_BYTES);
});

test('FeishuCardStream 在 CardKit 模式下保持 sequence 严格递增并按序关闭流式再全量更新', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method || 'GET', body });
    if (url.endsWith('/open-apis/cardkit/v1/cards') && init.method === 'POST') {
      return makeJsonResponse({ code: 0, data: { card_id: 'card_123' } });
    }
    if (url.includes('/im/v1/messages/om_user/reply')) {
      return makeJsonResponse({ code: 0, data: { message_id: 'om_bot_1' } });
    }
    return makeJsonResponse({ code: 0, data: {} });
  };

  const client = new FeishuCardClient({
    openBaseUrl: 'https://open.feishu.cn',
    getToken: async () => 'tok_test',
    fetchImpl: mockFetch,
    cardMode: 'auto',
    onWarn: () => {},
  });

  const stream = new FeishuCardStream({
    client,
    replyToMessageId: 'om_user',
    title: 'Direct Agent',
    modelLabel: 'test-model',
    cardkitThrottleMs: 10,
  });

  await stream.ensureStarted();
  stream.onToolStart({ toolCallId: 'tc1', name: 'read', detail: 'README.md' });
  stream.onToolEnd({ toolCallId: 'tc1', name: 'read', isError: false });
  stream.onTextDelta('你好，这是第一段流式输出');
  await new Promise((r) => setTimeout(r, 30));
  await stream.finalize({ status: 'done', text: '| A | B |\n|---|---|\n| 1 | 2 |' });

  assert.equal(stream.mode, 'cardkit');
  assert.equal(calls[0].url, 'https://open.feishu.cn/open-apis/cardkit/v1/cards');
  assert.equal(calls[1].url, 'https://open.feishu.cn/open-apis/im/v1/messages/om_user/reply');
  assert.deepEqual(JSON.parse(calls[1].body.content), { type: 'card', data: { card_id: 'card_123' } });

  // 验证所有带 sequence 的 CardKit 调用严格递增
  const seqCalls = calls.filter((c) => c.body && typeof c.body.sequence === 'number');
  assert.ok(seqCalls.length >= 3, `expected >=3 sequence calls, got ${seqCalls.length}`);
  for (let i = 1; i < seqCalls.length; i++) {
    assert.ok(seqCalls[i].body.sequence > seqCalls[i - 1].body.sequence, 'sequence must strictly increase');
  }

  // 验证收尾顺序：先 settings 关闭 streaming_mode，再 PUT 全量替换卡片
  const settingsIdx = calls.findIndex((c) => c.url.endsWith('/cards/card_123/settings') && c.method === 'PATCH');
  const fullUpdateIdx = calls.findIndex((c) => c.url.endsWith('/cards/card_123') && c.method === 'PUT');
  assert.ok(settingsIdx > 0 && fullUpdateIdx > settingsIdx, 'settings patch must precede full PUT');
  assert.deepEqual(JSON.parse(calls[settingsIdx].body.settings).config.streaming_mode, false);
  const finalCard = JSON.parse(calls[fullUpdateIdx].body.card.data);
  assert.equal(finalCard.header.template, 'green');
  assert.ok(finalCard.body.elements.some((e) => e.tag === 'collapsible_panel'));
});

test('CardKit 缺权限 (99991672) 时自动降级为 Card 2.0 PATCH 模式并在进程内缓存', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method || 'GET', body });
    if (url.endsWith('/open-apis/cardkit/v1/cards')) {
      return makeJsonResponse({ code: 99991672, msg: 'Access denied. Missing cardkit:card:write' }, 403);
    }
    if (url.includes('/im/v1/messages/om_u1/reply') || url.includes('/im/v1/messages/om_u2/reply')) {
      return makeJsonResponse({ code: 0, data: { message_id: 'om_card_1' } });
    }
    if (url.endsWith('/im/v1/messages/om_card_1') && init.method === 'PATCH') {
      return makeJsonResponse({ code: 0, data: {} });
    }
    return makeJsonResponse({ code: 0, data: {} });
  };

  const client = new FeishuCardClient({
    openBaseUrl: 'https://open.feishu.cn',
    getToken: async () => 'tok_test',
    fetchImpl: mockFetch,
    cardMode: 'auto',
    onWarn: () => {},
  });

  // 第一轮：探测 CardKit 403 -> 自动切换 PATCH
  const s1 = new FeishuCardStream({ client, replyToMessageId: 'om_u1', patchThrottleMs: 10 });
  await s1.ensureStarted();
  assert.equal(s1.mode, 'patch');
  assert.equal(client.effectiveMode(), 'patch');
  await s1.finalize({ status: 'aborted', text: '已中止' });

  const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/im/v1/messages/om_card_1'));
  assert.ok(patchCall);
  assert.equal(typeof patchCall.body.content, 'string');
  assert.equal(patchCall.body.msg_type, undefined);
  assert.equal(JSON.parse(patchCall.body.content).header.template, 'grey');

  // 第二轮：缓存生效，不再重复请求 /cardkit/v1/cards
  const cardkitBefore = calls.filter((c) => c.url.includes('/cardkit/')).length;
  const s2 = new FeishuCardStream({ client, replyToMessageId: 'om_u2', patchThrottleMs: 10 });
  await s2.ensureStarted();
  await s2.finalize({ status: 'done', text: '第二轮完成' });
  const cardkitAfter = calls.filter((c) => c.url.includes('/cardkit/')).length;
  assert.equal(cardkitAfter, cardkitBefore);
});

test('超长最终回复自动拆分多张卡片，且卡片整体失败时安全兜底到 fallbackReply', async () => {
  const replies = [];
  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (url.includes('/reply')) {
      replies.push(body);
      return makeJsonResponse({ code: 0, data: { message_id: `om_${replies.length}` } });
    }
    return makeJsonResponse({ code: 0, data: {} });
  };

  const client = new FeishuCardClient({
    openBaseUrl: 'https://open.feishu.cn',
    getToken: async () => 'tok',
    fetchImpl: mockFetch,
    cardMode: 'patch',
    onWarn: () => {},
  });

  const longText = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：${'内容测试'.repeat(20)}`).join('\n');
  const s = new FeishuCardStream({ client, replyToMessageId: 'om_long' });
  await s.ensureStarted();
  await s.finalize({ status: 'done', text: longText });
  // 首卡 1 次 reply + 至少 1 张续卡 reply
  assert.ok(replies.length >= 2, `expected continuation cards, got ${replies.length}`);

  // 卡片接口全挂时必须回落到 fallbackReply
  const fallbacks = [];
  const brokenClient = new FeishuCardClient({
    openBaseUrl: 'https://open.feishu.cn',
    getToken: async () => 'tok',
    fetchImpl: async () => makeJsonResponse({ code: 500, msg: 'boom' }, 500),
    cardMode: 'patch',
    onWarn: () => {},
  });
  await replyStaticCard(
    brokenClient,
    'om_fb',
    { title: '状态', status: 'info', markdown: '兜底内容' },
    async (mid, txt) => { fallbacks.push({ mid, txt }); return 'om_text'; },
  );
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].txt, '兜底内容');
});

test('默认启用话题回复 (reply_in_thread)，遇 230071 自动降级普通回复并按 chatId 缓存', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method, body });
    if (url.includes('/im/v1/messages/om_group/reply')) {
      assert.equal(body.reply_in_thread, true);
      return makeJsonResponse({ code: 0, data: { message_id: 'om_group_reply' } });
    }
    if (url.includes('/im/v1/messages/om_legacy/reply')) {
      if (body.reply_in_thread) {
        return makeJsonResponse({ code: 230071, msg: 'The group to which the message belongs does not support reply in thread' }, 400);
      }
      return makeJsonResponse({ code: 0, data: { message_id: 'om_legacy_reply' } });
    }
    return makeJsonResponse({ code: 0, data: { message_id: 'om_next' } });
  };

  const client = new FeishuCardClient({
    openBaseUrl: 'https://open.feishu.cn',
    getToken: async () => 'tok',
    fetchImpl: mockFetch,
    cardMode: 'patch',
    replyInThreadMode: 'auto',
    onWarn: () => {},
  });

  // 支持话题的会话直接带上 reply_in_thread: true
  const okId = await replyStaticCard(client, 'om_group', { chatId: 'oc_group', title: '测试', status: 'info', markdown: 'hi' });
  assert.equal(okId, 'om_group_reply');

  // 不支持话题的会话收到 230071 后立即降级重试成功，并记住该 chatId
  const fbId = await replyStaticCard(client, 'om_legacy', { chatId: 'oc_legacy', title: '测试', status: 'info', markdown: 'hi' });
  assert.equal(fbId, 'om_legacy_reply');
  assert.equal(client.shouldReplyInThread('oc_legacy'), false);
  assert.equal(client.shouldReplyInThread('oc_group'), true);

  // 同一个 oc_legacy 再次回复时直接不再携带 reply_in_thread
  await replyStaticCard(client, 'om_legacy_2', { chatId: 'oc_legacy', title: '测试2', status: 'info', markdown: 'hi2' });
  const secondLegacy = calls.find((c) => c.url.includes('om_legacy_2'));
  assert.equal(secondLegacy.body.reply_in_thread, undefined);
});
