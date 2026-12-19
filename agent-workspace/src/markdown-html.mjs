// Markdown → 正文 HTML 的公共实现。
//
// 三个报告样式（report / blog / deck）共用同一套安全规则：
//   1. `marked` 默认原样放行正文里的 HTML，等于让报告内容获得执行权；这里一律转成字面文本。
//   2. 宽表格直接躺在正文里会把整页撑宽，统一包进 `.table-wrap`。
//   3. 链接与图片的 URL 协议必须白名单：marked 不会拦 `javascript:` / `data:text/html`，
//      而 blog / deck 模板的 CSP 带 `script-src 'unsafe-inline'`，点击就会执行。
import {marked} from 'marked';

export const escapeHtml = value => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const SAFE_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const SAFE_IMAGE_SCHEMES = new Set(['http:', 'https:']);
// 浏览器会忽略协议前的空白与控制字符，判断前先去掉，避免 `java\nscript:` 这类绕过。
const compactUrl = value => String(value ?? '').trim().replace(/[\u0000-\u0020\u007f]/g, '');

function urlScheme(value) {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(compactUrl(value));
  return match ? `${match[1].toLowerCase()}:` : null;
}

/** 相对地址（含 #anchor、//host）没有协议，按原样放行；有协议的只认白名单。 */
function safeUrl(value, kind = 'link') {
  const scheme = urlScheme(value);
  if (!scheme) return true;
  if (kind === 'image' && scheme === 'data:') {
    return /^data:image\/(?:png|jpe?g|gif|webp|avif);/i.test(compactUrl(value));
  }
  return (kind === 'image' ? SAFE_IMAGE_SCHEMES : SAFE_LINK_SCHEMES).has(scheme);
}

function createRenderer({numberH2 = false} = {}) {
  const renderer = new marked.Renderer();
  const originalTable = renderer.table.bind(renderer);
  const originalLink = renderer.link.bind(renderer);
  const originalImage = renderer.image.bind(renderer);
  const originalHeading = renderer.heading.bind(renderer);

  renderer.table = token => `<div class="table-wrap">${originalTable(token)}</div>`;
  renderer.html = token => escapeHtml(typeof token === 'string' ? token : (token?.text ?? token?.raw ?? ''));

  // 不安全协议的链接降级为纯文本：不生成 href，避免用户点到可执行 URL。
  renderer.link = token => {
    if (safeUrl(token?.href, 'link')) return originalLink(token);
    return renderer.parser?.parseInline(token?.tokens ?? []) ?? escapeHtml(token?.text ?? '');
  };
  renderer.image = token => {
    if (safeUrl(token?.href, 'image')) return originalImage(token);
    return escapeHtml(token?.text ?? '');
  };

  if (numberH2) {
    let count = 0;
    renderer.heading = token => {
      const html = originalHeading(token);
      if (token?.depth !== 2) return html;
      count += 1;
      return html.replace('<h2>', `<h2><span class="n">${String(count).padStart(2, '0')}</span>`);
    };
  }
  return renderer;
}

/**
 * 把 Markdown 渲染成正文 HTML。
 * numberH2=true 时给二级标题自动编号（blog 模板的左边栏节号），编号从 01 开始。
 */
export function renderMarkdown(markdown, {numberH2 = false} = {}) {
  return marked.parse(String(markdown), { gfm: true, breaks: false, renderer: createRenderer({numberH2}) });
}

/** 行内 Markdown（标题、导语这类单行文本用），同样转义原始 HTML、过滤危险协议。 */
export function renderInlineMarkdown(markdown) {
  return marked.parseInline(String(markdown), { gfm: true, breaks: false, renderer: createRenderer() });
}
