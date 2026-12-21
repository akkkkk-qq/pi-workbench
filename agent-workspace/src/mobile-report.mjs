// 产物页模板：移植作者 publish-artifact 的 convert-md.js（`marked` + 单文件 HTML）。
//
// 作者原版用 CommonJS require 引入 marked 并手写内联样式；这里做三处等价适配：
//   1. 改成 ESM import，与仓库其余模块一致
//   2. 保留作者的 CSS 原样，只补一条 CSP（作者原版没有，但报告页不需要脚本）
//   3. 对外仍导出 renderMobileReport / mobileHtmlProblem，接口与之前一致
// 视觉与作者一致：900px 单栏、16px 正文 1.7 行高、深浅色自适应、表格可横向滚动且表头吸顶。
import {readFileSync,writeFileSync} from 'node:fs';
import {basename,extname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {escapeHtml as escape, renderMarkdown} from './markdown-html.mjs';

/** 作者原版样式，逐行保留。改动会让页面与他产出的不一致，所以除注释外不要动数值。 */
const CSS=`
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;max-width:900px;margin:0 auto;padding:24px 20px calc(80px + env(safe-area-inset-bottom));line-height:1.7;font-size:16px;word-wrap:break-word;overflow-wrap:break-word}
h1{border-bottom:2px solid #8884;padding-bottom:10px;font-size:1.5em;line-height:1.3}
h2{margin-top:2em;border-bottom:1px solid #8884;padding-bottom:6px;font-size:1.25em;line-height:1.3}
h3{margin-top:1.5em;font-size:1.1em;line-height:1.3}
h1,h2,h3,h4{overflow-wrap:break-word}
code{background:#8882;padding:2px 5px;border-radius:4px;font-size:.88em;overflow-wrap:break-word}
pre{background:#1e1e1e;color:#e6e6e6;padding:14px;border-radius:8px;overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%}
pre code{background:none;padding:0;font-size:.9em;white-space:pre;word-break:normal;overflow-wrap:normal}
/* tables: scrollable wrapper, never squished */
.table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%;margin:1em 0;border-radius:6px}
table{border-collapse:collapse;width:100%;margin:0;font-size:.92em;min-width:0}
th,td{border:1px solid #8885;padding:7px 10px;text-align:left;vertical-align:top;overflow-wrap:break-word}
th{background:#8882;position:sticky;top:0}
blockquote{border-left:4px solid #8885;margin:1em 0;padding:4px 14px;color:#888}
a{color:#3b82f6;overflow-wrap:break-word}
img{max-width:100%;height:auto}
hr{border:none;border-top:1px solid #8884}
ul,ol{padding-left:1.4em}
/* mobile */
@media (max-width:640px){
  body{padding:16px 14px calc(60px + env(safe-area-inset-bottom));font-size:16px;line-height:1.75}
  h1{font-size:1.35em}
  h2{font-size:1.15em}
  pre{padding:12px;font-size:.85em}
  th,td{padding:6px 8px;font-size:.88em}
  .table-wrap{margin:.8em 0}
  code{font-size:.85em}
}
`;

/**
 * Markdown → 单文件 HTML，与作者 convert-md.js 的输出一致。
 *
 * 表格必须包进 `.table-wrap`：宽表格直接躺在正文里会把整页撑宽，
 * 手机上表现为整页左右滑动、正文被挤成一条。作者用自定义 renderer 做这件事，这里照搬。
 */
export function renderMobileReport(markdown,title='任务报告'){
  const body=renderMarkdown(markdown);
  const safeTitle=escape(title);
  return `<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'">
<title>${safeTitle}</title>
<style>${CSS}</style></head><body>
${body}</body></html>`;
}

function interactiveCspProblem(content){
  content=content.replace(/&(?:apos|#39|#x27);/gi,"'");
  if(/[^\t\n\f\r\x20-\x7e]|&/.test(content))return '交互页 CSP 应使用普通 ASCII 字符，不能包含实体引用';
  const required=new Map([
    ['default-src',"'none'"],['script-src',"'unsafe-inline'"],['style-src',"'unsafe-inline'"],
    ['connect-src',"'none'"],['base-uri',"'none'"],['form-action',"'none'"],
  ]);
  const seen=new Set();
  for(const part of content.toLowerCase().split(';')){
    if(!part.trim())continue;
    const [name,...values]=part.trim().split(/[\t\n\f\r ]+/);
    // 元素和事件属性的专用指令会覆盖 script-src 的回退规则。
    const expected=required.get(name);
    if(expected||name==='script-src-elem'||name==='script-src-attr'){
      if(seen.has(name))return '交互页 CSP 指令重复：'+name;
      if(values.length!==1||(expected?values[0]!==expected:!["'none'","'unsafe-inline'"].includes(values[0])))
        return '交互页 CSP 的 '+name+' 仅允许 '+(expected??"'none' 或 'unsafe-inline'");
      seen.add(name);
    }
  }
  for(const name of required.keys())if(!seen.has(name))return '交互页 CSP 缺少 '+name;
}

// 仅从文档开头连续读取 head 元素，避免把注释、标题、脚本字符串或正文里的 meta 当成授权。
function interactiveHead(text){
  const token=/[\t\n\f\r ]*(?:<!--[\s\S]*?-->|<!doctype html>|<(html|head|meta|link|base|title|style|script)(?=[\t\n\f\r />])((?:"[^"]*"|'[^']*'|[^"'<>])*)>)/iy;
  if(text.startsWith('\uFEFF'))token.lastIndex=1;
  let interactive=false,head=false,script=false,late=false;
  const policies=[];
  let match;
  while((match=token.exec(text))){
    const tag=match[1]?.toLowerCase();
    if(!tag||tag==='html')continue;
    if(tag==='head'){head=true;continue;}
    if(!head)break;
    if(tag==='meta'){
      const attrs=new Map();
      for(const attr of match[2].matchAll(/([^\t\n\f\r =/>]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+)))?/g)){
        const key=attr[1].toLowerCase();
        if(!attrs.has(key))attrs.set(key,attr[2]??attr[3]??attr[4]??'');
      }
      const content=attrs.get('content')??'';
      if(attrs.get('name')?.toLowerCase()==='work-pi-artifact'&&content==='interactive')interactive=true;
      if(attrs.get('http-equiv')?.toLowerCase()==='content-security-policy'){
        policies.push(content);
        late ||= script;
      }
    }
    if(tag==='title'||tag==='style'||tag==='script'){
      script ||= tag==='script';
      const end=new RegExp('</'+tag+'[\\t\\n\\f\\r ]*>','ig');
      end.lastIndex=token.lastIndex;
      if(!end.exec(text))break;
      token.lastIndex=end.lastIndex;
    }
  }
  if(interactive)return {policies,late};
}

/**
 * 手机适配检查。返回问题描述，合格时返回 undefined。
 *
 * 只查 viewport 是不够的：宽表格直接躺在正文里会把整页撑宽，
 * 手机上表现为整页左右滑动、正文被挤成一条——这是交付后最容易被察觉的缺陷。
 */
export function mobileHtmlProblem(data){
  const text=Buffer.from(data).toString('utf8');
  if(!/<!doctype html>/i.test(text)||!/<html\b/i.test(text))return '缺少完整 HTML 文档';
  if(!/<meta\b[^>]*name=["']viewport["'][^>]*content=["'][^"']*width=device-width/i.test(text))return '缺少手机 viewport';
  const tables=(text.match(/<table\b/gi)||[]).length;
  // 作者用 table-wrap，旧版本地模板用 table-scroll；两种都算合格，避免历史页面被误判。
  const wrappers=(text.match(/<div\b[^>]*class=["'][^"']*\btable-(?:wrap|scroll)\b/gi)||[]).length;
  if(tables>wrappers)return `有 ${tables-wrappers} 个表格没有包在可横向滚动的容器里，手机上会把页面撑破`;
  const interactive=/work-pi-artifact/i.test(text)&&interactiveHead(text);
  if(interactive){
    if(!interactive.policies.length)return '交互页 head 中缺少 Content-Security-Policy（CSP）';
    if(interactive.late)return '交互页 CSP 必须位于首个脚本之前';
    for(const policy of interactive.policies){
      const problem=interactiveCspProblem(policy);
      if(problem)return problem;
    }
    if(/<iframe\b/i.test(text))return '交互页不允许 iframe';
    for(const tag of text.matchAll(/<script\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi)){
      if(/[\s/]src(?=[\s=/>])/i.test(tag[0].replace(/"[^"]*"|'[^']*'/g,'')))
        return '交互页不允许带 src 的外部脚本';
    }
    return undefined;
  }
  // report 样式不允许任何脚本；blog / deck 是带固定引擎脚本的整套模板，
  // 只有页面自报 `work-pi-template:*` 生成标记时才放行，正文里的原始 HTML 已被转义。
  const enginePage=/<meta\b[^>]*name=["']generator["'][^>]*content=["']work-pi-template:[a-z-]+["']/i.test(text);
  if(/<script\b/i.test(text)&&!enginePage)return '报告页面不应包含脚本';
  return undefined;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [source,target,title]=process.argv.slice(2);
  if(!source||!target)throw Error('用法：node mobile-report.mjs <源Markdown> <最终HTML> [标题]；必须在验收前生成');
  writeFileSync(target,renderMobileReport(readFileSync(source,'utf8'),title||basename(source,extname(source))));
}
