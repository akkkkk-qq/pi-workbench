import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseInboundMessage,
  detectMimeType,
  sanitizeFileName,
  isBlockedSensitivePath,
  extractOutboundAttachments,
  downloadInboundAttachments,
  sendLocalAttachment,
  feishuFileType,
} from './media.mjs';

// 最小合法 PNG 头魔数（足够触发魔数检测）
const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

test('parseInboundMessage 正确解析 text / image / file / post（含图文混排）与未知类型', () => {
  const t = parseInboundMessage({ message: { message_type: 'text', content: JSON.stringify({ text: '@_user_1 帮我看日志' }) } });
  assert.equal(t.text, '帮我看日志');
  assert.equal(t.unsupported, false);

  const img = parseInboundMessage({ message: { message_type: 'image', content: JSON.stringify({ image_key: 'img_v2_abc' }) } });
  assert.deepEqual(img.images, [{ key: 'img_v2_abc' }]);
  assert.equal(img.unsupported, false);

  const file = parseInboundMessage({
    message: { message_type: 'file', content: JSON.stringify({ file_key: 'file_v2_1', file_name: '../../evil:report?.pdf' }) },
  });
  assert.equal(file.files.length, 1);
  assert.equal(file.files[0].key, 'file_v2_1');
  assert.equal(file.files[0].name, 'evil_report_.pdf');

  const post = parseInboundMessage({
    message: {
      message_type: 'post',
      content: JSON.stringify({
        title: '报错截图',
        content: [
          [{ tag: 'text', text: '看下这张图 ' }, { tag: 'a', text: '链接', href: 'https://example.com' }],
          [{ tag: 'img', image_key: 'img_in_post' }],
        ],
      }),
    },
  });
  assert.match(post.text, /报错截图/);
  assert.match(post.text, /\[链接\]\(https:\/\/example\.com\)/);
  assert.deepEqual(post.images, [{ key: 'img_in_post' }]);

  const unknown = parseInboundMessage({ message: { message_type: 'sticker', content: '{}' } });
  assert.equal(unknown.unsupported, true);
});

test('detectMimeType / sanitizeFileName / feishuFileType / 敏感凭据拦截', () => {
  assert.equal(detectMimeType(FAKE_PNG, 'application/octet-stream', 'x.bin'), 'image/png');
  assert.equal(sanitizeFileName('..\\..\\a<b>:c?.txt'), 'a_b__c_.txt');
  assert.equal(feishuFileType('report.PDF'), 'pdf');
  assert.equal(feishuFileType('sheet.xlsx'), 'xls');
  assert.equal(feishuFileType('archive.tar.gz'), 'stream');

  assert.equal(isBlockedSensitivePath('D:\\Game\\work-pi\\.pi-agent-joye\\auth.json'), true);
  assert.equal(isBlockedSensitivePath('D:\\Game\\work-pi\\.pi-agent-joye\\telegram.json'), true);
  assert.equal(isBlockedSensitivePath('D:\\Game\\work-pi\\.pi-agent-joye\\local-secrets.env'), true);
  assert.equal(isBlockedSensitivePath('D:\\Game\\work-pi\\.pi-agent-joye\\feishu-agent\\config.json'), true);
  assert.equal(isBlockedSensitivePath('D:\\Game\\work-pi\\.pi-agent-joye\\credentials\\totp.bin'), true);
  assert.equal(isBlockedSensitivePath('D:\\Game\\work-pi\\keys\\server.pem'), true);
  assert.equal(isBlockedSensitivePath('D:\\Game\\work-pi\\reports\\summary.pdf'), false);
  assert.equal(isBlockedSensitivePath('D:\\Game\\work-pi\\chart.png'), false);
});

test('extractOutboundAttachments 提取外发标记并清理正文', () => {
  const raw = [
    '报告已经生成好了：',
    '[FEISHU_IMAGE: "D:\\tmp\\chart 1.png"]',
    '[FEISHU_FILE: ./output/report.pdf]',
    '[FEISHU_FILE: ./output/report.pdf]', // 重复项应去重
    '请查收。',
  ].join('\n');
  const { cleanText, attachments } = extractOutboundAttachments(raw);
  assert.equal(attachments.length, 2);
  assert.deepEqual(attachments[0], { kind: 'image', rawPath: 'D:\\tmp\\chart 1.png' });
  assert.deepEqual(attachments[1], { kind: 'file', rawPath: './output/report.pdf' });
  assert.ok(!cleanText.includes('FEISHU_IMAGE') && !cleanText.includes('FEISHU_FILE'));
  assert.match(cleanText, /报告已经生成好了/);
  assert.match(cleanText, /请查收/);
});

test('downloadInboundAttachments 下载图片并转为 Pi RPC ImageContent，文件落盘本地', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-media-in-'));
  try {
    const requested = [];
    const mockFetch = async (url) => {
      requested.push(url);
      if (url.includes('type=image')) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
          arrayBuffer: async () => FAKE_PNG,
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/plain' : null) },
        arrayBuffer: async () => Buffer.from('hello log file', 'utf8'),
      };
    };

    const res = await downloadInboundAttachments({
      openBaseUrl: 'https://open.feishu.cn',
      getToken: async () => 'tok',
      fetchImpl: mockFetch,
      messageId: 'om_msg_99',
      parsed: {
        images: [{ key: 'img_1' }],
        files: [{ key: 'file_1', name: 'debug.log', resourceType: 'file' }],
      },
      inboxDir: dir,
    });

    assert.equal(res.errors.length, 0);
    assert.equal(res.savedImages.length, 1);
    assert.equal(res.savedFiles.length, 1);
    assert.equal(res.rpcImages.length, 1);
    assert.equal(res.rpcImages[0].type, 'image');
    assert.equal(res.rpcImages[0].mimeType, 'image/png');
    assert.equal(res.rpcImages[0].data, FAKE_PNG.toString('base64'));
    assert.ok(requested.some((u) => u.includes('/resources/img_1?type=image')));
    assert.ok(requested.some((u) => u.includes('/resources/file_1?type=file')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('sendLocalAttachment 上传图片/文件并回复消息，且拦截敏感凭据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feishu-media-out-'));
  try {
    const imgPath = join(dir, 'shot.png');
    const pdfPath = join(dir, 'doc.pdf');
    const secretPath = join(dir, 'auth.json');
    await writeFile(imgPath, FAKE_PNG);
    await writeFile(pdfPath, Buffer.from('%PDF-1.4\nhello', 'utf8'));
    await writeFile(secretPath, '{"token":"secret"}');

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body });
      if (url.endsWith('/open-apis/im/v1/images')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { image_key: 'img_up_1' } }) };
      }
      if (url.endsWith('/open-apis/im/v1/files')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { file_key: 'file_up_1' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: 'om_sent' } }) };
    };

    const imgSent = await sendLocalAttachment({
      openBaseUrl: 'https://open.feishu.cn',
      getToken: async () => 'tok',
      fetchImpl: mockFetch,
      replyToMessageId: 'om_reply',
      filePath: imgPath,
      cwd: dir,
      kind: 'auto',
    });
    assert.equal(imgSent.kind, 'image');
    const imgReply = calls.find((c) => c.url.includes('/reply'));
    assert.deepEqual(JSON.parse(imgReply.body), { msg_type: 'image', content: JSON.stringify({ image_key: 'img_up_1' }) });

    const pdfSent = await sendLocalAttachment({
      openBaseUrl: 'https://open.feishu.cn',
      getToken: async () => 'tok',
      fetchImpl: mockFetch,
      replyToMessageId: 'om_reply',
      filePath: pdfPath,
      cwd: dir,
      kind: 'auto',
    });
    assert.equal(pdfSent.kind, 'file');

    await assert.rejects(
      () => sendLocalAttachment({
        openBaseUrl: 'https://open.feishu.cn',
        getToken: async () => 'tok',
        fetchImpl: mockFetch,
        replyToMessageId: 'om_reply',
        filePath: secretPath,
        cwd: dir,
        kind: 'file',
      }),
      /禁止通过飞书发送敏感凭据文件/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
