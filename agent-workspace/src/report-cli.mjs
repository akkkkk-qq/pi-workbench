// 报告渲染命令行：被 bin/report.ps1 调用。
//
// 用法：node report-cli.mjs <源Markdown> <最终HTML> [标题] [样式] [站点名]
// 样式：report（默认）/ blog / deck
import {readFileSync, writeFileSync} from 'node:fs';
import {basename, extname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {REPORT_STYLES, renderReport} from './report-templates.mjs';

export function runReportCli(argv) {
  const [source, target, title, style, siteName] = argv;
  if (!source || !target) {
    throw Error('用法：node report-cli.mjs <源Markdown> <最终HTML> [标题] [样式] [站点名]');
  }
  const selected = (style || 'report').toLowerCase();
  if (!REPORT_STYLES.includes(selected)) {
    throw Error(`未知样式：${selected}；可选 ${REPORT_STYLES.join(' / ')}`);
  }
  writeFileSync(target, renderReport(
    readFileSync(source, 'utf8'),
    title || basename(source, extname(source)),
    selected,
    {siteName: siteName || 'Work Pi'},
  ));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runReportCli(process.argv.slice(2));
}
