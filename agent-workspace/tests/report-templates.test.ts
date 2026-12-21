import test from 'node:test';
import assert from 'node:assert/strict';
import {renderBlogReport, renderSlideDeck, renderReport} from '../src/report-templates.mjs';
import {mobileHtmlProblem} from '../src/mobile-report.mjs';

const blogSource = '# 季度报告\n\n这是一段导语，概括全文结论。\n\n## 第一节\n\n正文内容，带一个[链接](https://example.test)。\n\n| 项目 | 依据 |\n| --- | --- |\n| A | 完成 |\n';

test('blog 模板：保留作者风格结构，导语进 hero，二级标题自动编号，表格可横滚', () => {
  const html = renderBlogReport(blogSource, '季度报告', {date: '2026-11-03', siteName: 'Work Pi'});
  assert.match(html, /work-pi-template:blog-style-html/);
  assert.match(html, /<div class="hero">/);
  assert.match(html, /<p class="dek">这是一段导语，概括全文结论。<\/p>/);
  assert.match(html, /<span class="n">01<\/span>第一节/);
  assert.match(html, /<div class="table-wrap"><table>/);
  assert.match(html, /id="theme-btn"/);
  assert.match(html, /Work Pi/);
  assert.equal(mobileHtmlProblem(html), undefined);
});

test('blog 模板：正文原始 HTML 被转义，模板引擎脚本是唯一的脚本来源', () => {
  const html = renderBlogReport('# 标题\n\n<script>alert(1)</script>\n');
  assert.ok(!html.includes('<script>alert(1)</script>'), '正文脚本不能原样进入页面');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal((html.match(/<script\b/gi) || []).length, 2, '只允许 CSP 之前的主题脚本和模板引擎脚本');
});

test('deck 模板：--- 分页，首页为 cover，总页数由 DOM 统计', () => {
  const source = '# 演示\n\n一句话介绍。\n\n---\n\n## 第一页\n\n- 要点一\n- 要点二\n\n---\n\n## 第二页\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n';
  const html = renderSlideDeck(source, '演示', {date: '2026-11-03'});
  assert.equal((html.match(/class="slide\b/g) || []).length, 3);
  assert.match(html, /class="slide active cover"/);
  assert.match(html, /id="total">3</);
  assert.match(html, /<div class="table-wrap"><table>/);
  assert.ok(!html.includes('localStorage'), '幻灯片不使用本地存储');
  assert.equal(mobileHtmlProblem(html), undefined);
});

test('deck 模板：没有 --- 时按二级标题分节', () => {
  const html = renderSlideDeck('# 标题\n\n导语\n\n## 甲\n\n内容甲\n\n## 乙\n\n内容乙\n', '标题');
  assert.equal((html.match(/class="slide\b/g) || []).length, 3);
  assert.match(html, /<h1 class="h-slide up" style="--i:1">甲<\/h1>/);
});

test('mobileHtmlProblem：无生成标记的普通页面仍禁止脚本', () => {
  const handMade = '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><script>alert(1)</script></body></html>';
  assert.match(mobileHtmlProblem(Buffer.from(handMade)) ?? '', /不应包含脚本/);
});

test('renderReport：未知样式回落到默认模板', () => {
  const html = renderReport('# 标题\n\n内容', '标题', 'unknown');
  assert.match(html, /<style>/);
  assert.ok(!html.includes('work-pi-template:blog-style-html'));
});

// 回归：marked 不拦 javascript:/data:/vbscript:，而 blog/deck 的 CSP 带 script-src 'unsafe-inline'，
// 一旦 href 原样输出，点击就能执行。这里同时覆盖正文、导语（renderInlineMarkdown）和图片。
test('blog/deck：危险链接协议降级为纯文本，安全链接保留', () => {
  const source = '# 标题\n\n导语。\n\n## 第一节\n\n[js](javascript:alert(1)) [大写](JaVaScRiPt:alert(2)) [data](data:text/html,<b>x</b>) [vb](vbscript:msgbox(1)) [ok](https://example.test/a) [mail](mailto:a@b.c)\n\n![bad](javascript:alert(3)) ![okimg](https://example.test/a.png)\n';
  for (const style of ['blog', 'deck'] as const) {
    const html = renderReport(source, '标题', style);
    assert.ok(!/href=["']?\s*javascript:/i.test(html), `${style}: javascript: href 必须消失`);
    assert.ok(!/href=["']?data:/i.test(html), `${style}: data: href 必须消失`);
    assert.ok(!/href=["']?vbscript:/i.test(html), `${style}: vbscript: href 必须消失`);
    assert.ok(!/<img[^>]+src=["']?javascript:/i.test(html), `${style}: javascript: 图片必须消失`);
    assert.match(html, /href="https:\/\/example\.test\/a"/);
    assert.match(html, /href="mailto:a@b\.c"/);
    assert.match(html, /<img src="https:\/\/example\.test\/a\.png"/);
  }
});

test('blog：导语里的危险链接也被过滤', () => {
  const html = renderBlogReport('# 标题\n\n[点我](javascript:alert(1)) 是导语\n\n正文', '标题');
  assert.ok(!html.includes('javascript:alert(1)'));
  assert.match(html, /点我/);
});

