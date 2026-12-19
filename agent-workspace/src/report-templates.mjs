// 报告模板：在作者 Joye 的三套视觉方案之间切换。
//
//   report（默认）— 作者 publish-artifact / convert-md.js 的 900px 单栏
//   blog          — 作者 blog-style-html：博客风、主题切换、滚动动画
//   deck          — 作者 terminal-slide-deck：青黑终端风、键盘/触摸翻页
//
// 两套新模板的 CSS/JS 原样放在 templates/ 下，本文件只负责把 Markdown 填进去。
// 正文原始 HTML 一律转义，模板脚本是固定的引擎代码，不接受内容注入。
import {readFileSync} from 'node:fs';
import {renderInlineMarkdown, renderMarkdown, escapeHtml} from './markdown-html.mjs';
import {renderMobileReport} from './mobile-report.mjs';

export const REPORT_STYLES = ['report', 'blog', 'deck'];

const templateUrl = (name, file) => new URL(`../templates/${name}/${file}`, import.meta.url);
const readTemplate = (name, file) => readFileSync(templateUrl(name, file), 'utf8');
const readAsset = (name, file) => readTemplate(name, file);

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readingMinutes(markdown) {
  const text = String(markdown).replace(/```[\s\S]*?```/g, '');
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const words = (text.replace(/[\u3400-\u9fff]/g, ' ').match(/[A-Za-z0-9]+/g) || []).length;
  return Math.max(1, Math.round(cjk / 400 + words / 220));
}

/** 取正文开头的一级标题（如果有），返回标题文本和去掉它之后的内容。 */
function splitLeadingH1(markdown) {
  const text = String(markdown).replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  const match = /^#\s+(.+?)\s*$/.exec(lines[i] ?? '');
  if (!match) return {heading: null, body: text};
  return {heading: match[1], body: lines.slice(i + 1).join('\n').replace(/^\n+/, '')};
}

/** 把开头的单行短段落抽成导语；太长或不是普通段落就不动。 */
function takeLeadParagraph(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  const buffer = [];
  while (i < lines.length && lines[i].trim()) {
    buffer.push(lines[i]);
    i += 1;
  }
  if (buffer.length !== 1) return {lead: null, body: markdown};
  const line = buffer[0].trim();
  if (/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|\||>|```|~~~|<)/.test(line)) return {lead: null, body: markdown};
  const plain = line.replace(/[*_`]/g, '').trim();
  if (!plain || plain.length > 180) return {lead: null, body: markdown};
  return {lead: line, body: lines.slice(i).join('\n').replace(/^\n+/, '')};
}

/** 去掉行内 Markdown 记号，给标题这类纯文本位置用。 */
function plainText(value) {
  return String(value)
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .trim();
}

/** 按 ``` / ~~~ 围栏切分，返回每一行是否在代码块内。 */
function fenceMap(lines) {
  const inFence = new Array(lines.length).fill(false);
  let fence = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence[index] = true;
      fence = !fence;
      return;
    }
    inFence[index] = fence;
  });
  return inFence;
}

function splitExplicitSlides(text) {
  const lines = text.split('\n');
  const inFence = fenceMap(lines);
  const parts = [];
  let current = [];
  lines.forEach((line, index) => {
    if (!inFence[index] && /^\s*---\s*$/.test(line)) {
      parts.push(current.join('\n'));
      current = [];
      return;
    }
    current.push(line);
  });
  parts.push(current.join('\n'));
  return parts.map(part => part.trim()).filter(Boolean);
}

function splitByH2(text) {
  const lines = text.split('\n');
  const inFence = fenceMap(lines);
  const starts = [];
  lines.forEach((line, index) => {
    if (!inFence[index] && /^##\s+/.test(line)) starts.push(index);
  });
  if (starts.length === 0) return [];
  const blocks = [lines.slice(0, starts[0]).join('\n')];
  starts.forEach((start, index) => {
    blocks.push(lines.slice(start, starts[index + 1] ?? lines.length).join('\n'));
  });
  return blocks.map(block => block.trim());
}

/** 找出块内的第一个标题，返回标题文本和标题行之外的内容。 */
function extractHeading(block) {
  const lines = block.split('\n');
  const inFence = fenceMap(lines);
  for (let index = 0; index < lines.length; index += 1) {
    if (inFence[index]) continue;
    const match = /^(#{1,3})\s+(.+?)\s*$/.exec(lines[index]);
    if (!match) continue;
    const rest = lines.slice(0, index).concat(lines.slice(index + 1)).join('\n').trim();
    return {heading: match[2], body: rest, onlyHeading: !rest};
  }
  return {heading: null, body: block, onlyHeading: false};
}

function firstParagraph(markdown) {
  const lines = String(markdown).split('\n');
  const inFence = fenceMap(lines);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line || inFence[index]) continue;
    if (/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|\||>|```|~~~|<)/.test(line)) continue;
    return line;
  }
  return '';
}

/** 封面副标题只取第一句，过长就截断——整段正文塞进封面会把版面压垮。 */
function coverSubtitle(markdown) {
  const first = firstParagraph(markdown);
  if (!first) return '';
  const sentence = first.split(/(?<=[。！？!?])\s*/)[0] || first;
  const plain = plainText(sentence);
  return plain.length > 80 ? `${plain.slice(0, 78).trim()}…` : plain;
}

/** 把 Markdown 规划成幻灯片：优先用 `---` 分页，否则按二级标题分节。 */
function planDeckBlocks(markdown) {
  const text = String(markdown).replace(/\r\n?/g, '\n');
  const explicit = splitExplicitSlides(text);
  if (explicit.length > 1) return explicit;
  const sections = splitByH2(text);
  if (sections.length > 0) return sections;
  const {heading, body} = splitLeadingH1(text);
  return [heading ? `# ${heading}\n\n${body}` : text];
}

export function renderBlogReport(markdown, title = '任务报告', options = {}) {
  const {heading, body} = splitLeadingH1(markdown);
  const pageTitle = title || heading || '任务报告';
  const {lead, body: content} = takeLeadParagraph(body);
  const date = options.date || today();
  const siteName = options.siteName || 'Work Pi';
  const titleHtml = escapeHtml(pageTitle);
  const css = `${readAsset('blog-style-html', 'style.css')}\n${readAsset('blog-style-html', 'report-extra.css')}`;
  const head = readTemplate('blog-style-html', 'head.html')
    .replace('__TITLE__', () => titleHtml)
    .replace('__SITE_NAME__', () => escapeHtml(siteName))
    .replace('__CSS__', () => css);
  const tail = readTemplate('blog-style-html', 'tail.html')
    .replace('__JS__', () => readTemplate('blog-style-html', 'script.js'));
  const hero = [
    '  <div class="hero">',
    '    <p class="kicker">REPORT</p>',
    `    <h1>${titleHtml}</h1>`,
    lead ? `    <p class="dek">${renderInlineMarkdown(lead)}</p>` : null,
    `    <div class="meta"><span>${date}</span><span>约 ${readingMinutes(markdown)} 分钟</span></div>`,
    '  </div>',
  ].filter(Boolean).join('\n');
  const article = `<article>\n${hero}\n${renderMarkdown(content, {numberH2: true})}\n</article>\n<footer>${escapeHtml(siteName)} · ${date} · 由 work-pi 生成</footer>\n`;
  return `${head}\n${article}\n${tail}`;
}

export function renderSlideDeck(markdown, title = '演示文稿', options = {}) {
  const blocks = planDeckBlocks(markdown);
  const date = options.date || today();
  const siteName = options.siteName || 'Work Pi';
  const slides = [];
  let sectionNo = 0;

  blocks.forEach((block, index) => {
    const slideId = `s${index + 1}`;
    if (index === 0) {
      const {heading, body} = splitLeadingH1(block);
      const coverTitle = title || heading || '演示文稿';
      const subtitle = coverSubtitle(body);
      slides.push(`  <section class="slide active cover" id="${slideId}">
    <div class="inner">
      <div>
        <div class="eyebrow up" style="--i:0">// REPORT · ${date}</div>
        <h1 class="h-cover up" style="--i:1">${escapeHtml(coverTitle)}</h1>
        ${subtitle ? `<div class="cover-sub up" style="--i:2">${renderInlineMarkdown(subtitle)}</div>` : ''}
        <div class="cover-line up" style="--i:3">&gt; ${blocks.length} slides &nbsp;·&nbsp; press → to start</div>
        <div class="cover-foot up" style="--i:4">${escapeHtml(siteName)} &nbsp;-&nbsp; ${date}</div>
      </div>
      <div class="term">
        <div class="term-bar"><i class="t1"></i><i class="t2"></i><i class="t3"></i><span class="ttl">report@work-pi: ~/deck</span></div>
        <div class="term-body">
          <div class="ln"><span class="pr">report@work-pi</span> <span class="m">~</span> $ present</div>
          <div class="ln o">&gt; loading slides...</div>
          <div class="ln o">&gt; ${blocks.length} slides · ${escapeHtml(plainText(coverTitle))}</div>
          <div class="ln"><span class="o">&gt; ready when you are</span><span class="cursor"></span></div>
        </div>
      </div>
    </div>
  </section>`);
      return;
    }

    const {heading, body, onlyHeading} = extractHeading(block);
    if (heading && onlyHeading) {
      sectionNo += 1;
      const number = String(sectionNo).padStart(2, '0');
      slides.push(`  <section class="slide" id="${slideId}">
    <div class="inner">
      <div class="sec-prompt up" style="--i:0">~/deck $ open <b>${number}</b></div>
      <div class="sec-wrap">
        <div class="sec-num up" style="--i:1">${number}</div>
        <div class="sec-meta">
          <h1 class="h-sec up" style="--i:2">${escapeHtml(plainText(heading))}</h1>
        </div>
      </div>
    </div>
  </section>`);
      return;
    }

    const headline = heading || firstParagraph(block) || `第 ${index + 1} 页`;
    const prose = renderMarkdown(body);
    slides.push(`  <section class="slide" id="${slideId}">
    <div class="inner narrow">
      <div class="eyebrow up" style="--i:0">&gt; report</div>
      <h1 class="h-slide up" style="--i:1">${escapeHtml(plainText(headline))}</h1>
      ${prose.trim() ? `<div class="prose up" style="--i:2">${prose}</div>` : ''}
    </div>
  </section>`);
  });

  const css = `${readAsset('terminal-slide-deck', 'engine.css')}\n${readAsset('terminal-slide-deck', 'report-extra.css')}`;
  return readTemplate('terminal-slide-deck', 'shell.html')
    .replace('__TITLE__', () => escapeHtml(title || '演示文稿'))
    .replace('__TOTAL__', () => String(slides.length))
    .replace('__SLIDES__', () => slides.join('\n'))
    .replace('__JS__', () => readTemplate('terminal-slide-deck', 'engine.js'))
    .replace('__CSS__', () => css);
}

/** 统一入口：style 决定用哪套模板。 */
export function renderReport(markdown, title = '任务报告', style = 'report', options = {}) {
  if (style === 'blog') return renderBlogReport(markdown, title, options);
  if (style === 'deck') return renderSlideDeck(markdown, title, options);
  return renderMobileReport(markdown, title);
}
