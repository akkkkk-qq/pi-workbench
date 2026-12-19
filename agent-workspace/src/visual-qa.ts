import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * 结构化多模态视觉验收（Visual QA）协议与证据落盘。
 *
 * 把「截图 + 原生多模态读图验收」从口头提示词提升为可核验的工程证据：
 * 1. 校验每张截图真实存在、非空、具有合法图像文件头（PNG/JPEG/WebP），计算真实字节数与 SHA-256；
 * 2. 将浏览器 DOM/控制台探测（consoleErrors/pageErrors/horizontalOverflow）与当前模型原生读图结论绑定；
 * 3. 严格区分 passed / failed / unverified：未原生读图、未核查敏感信息、存在控制台报错或横向溢出时
 *    一律禁止判为 passed；
 * 4. 落盘 JSON + Markdown 证据文件，可直接作为正式交付 `goal_review_submit(evidence=...)` 的验收依据。
 */

export type ImageFormat = 'png' | 'jpeg' | 'webp';
export type VisualQaVerdict = 'passed' | 'failed' | 'unverified';

export interface VisualQaShotInput {
  label: string;
  screenshotPath: string;
  viewport: { width: number; height: number };
  loadPassed: boolean;
  layoutPassed: boolean;
  horizontalOverflow: boolean;
  consoleErrors: number;
  pageErrors: number;
  nativeVisionVerified: boolean;
  sensitiveInfoChecked: boolean;
  findings: string[];
}

export interface VisualQaShotEvidence extends VisualQaShotInput {
  format: ImageFormat;
  bytes: number;
  sha256: string;
  shotVerdict: VisualQaVerdict;
  failureReasons: string[];
}

export interface VisualQaRecordInput {
  target: string;
  taskId?: string;
  modelId: string;
  attempt: number;
  outputDir: string;
  proxyVerifiedNative?: boolean;
  notes?: string;
  shots: VisualQaShotInput[];
}

export interface VisualQaReport {
  id: string;
  schemaVersion: 1;
  createdAt: string;
  target: string;
  taskId: string | null;
  modelId: string;
  proxyVerifiedNative: boolean;
  attempt: number;
  maxAttempts: 3;
  verdict: VisualQaVerdict;
  summary: string;
  failureReasons: string[];
  notes: string | null;
  shots: VisualQaShotEvidence[];
  jsonPath: string;
  markdownPath: string;
}

const MAX_SHOT_BYTES = 25 * 1024 * 1024;

export function detectImageFormat(buffer: Buffer): ImageFormat | null {
  if (buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }
  if (buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'webp';
  }
  return null;
}

export function verifyScreenshotFile(filePath: string): { format: ImageFormat; bytes: number; sha256: string } {
  const trimmed = filePath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new Error(`截图路径必须是绝对路径：${filePath}`);
  }
  if (!existsSync(trimmed)) {
    throw new Error(`截图文件不存在：${trimmed}`);
  }
  const stat = statSync(trimmed);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`截图文件为空或不是普通文件：${trimmed}`);
  }
  if (stat.size > MAX_SHOT_BYTES) {
    throw new Error(`截图文件超过上限（25MB）：${trimmed}`);
  }
  const buffer = readFileSync(trimmed);
  const format = detectImageFormat(buffer);
  if (!format) {
    throw new Error(`截图文件头不是合法的 PNG/JPEG/WebP：${trimmed}`);
  }
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return { format, bytes: buffer.length, sha256 };
}

function evaluateShot(input: VisualQaShotInput): VisualQaShotEvidence {
  const label = input.label.trim();
  if (!label) throw new Error('每个截图项必须提供非空 label');
  if (!Number.isInteger(input.viewport.width) || input.viewport.width <= 0 ||
    !Number.isInteger(input.viewport.height) || input.viewport.height <= 0) {
    throw new Error(`截图 ${label} 的视口尺寸必须是正整数`);
  }
  if (!Number.isInteger(input.consoleErrors) || input.consoleErrors < 0 ||
    !Number.isInteger(input.pageErrors) || input.pageErrors < 0) {
    throw new Error(`截图 ${label} 的错误计数必须是非负整数`);
  }

  const file = verifyScreenshotFile(input.screenshotPath);
  const failureReasons: string[] = [];

  if (!input.loadPassed) failureReasons.push(`${label}: 页面未正常加载`);
  if (!input.layoutPassed) failureReasons.push(`${label}: 布局/裁切验收未通过`);
  if (input.horizontalOverflow) failureReasons.push(`${label}: 存在整页横向溢出`);
  if (input.consoleErrors > 0) failureReasons.push(`${label}: 存在 ${input.consoleErrors} 条 console error`);
  if (input.pageErrors > 0) failureReasons.push(`${label}: 存在 ${input.pageErrors} 条未捕获页面异常`);
  if (!input.sensitiveInfoChecked) failureReasons.push(`${label}: 尚未完成敏感信息检查`);

  let shotVerdict: VisualQaVerdict;
  if (failureReasons.length > 0) {
    shotVerdict = 'failed';
  } else if (!input.nativeVisionVerified) {
    shotVerdict = 'unverified';
    failureReasons.push(`${label}: 当前模型未执行原生读图核验，不能记为通过`);
  } else {
    shotVerdict = 'passed';
  }

  return {
    ...input,
    label,
    screenshotPath: resolve(input.screenshotPath),
    findings: input.findings.map(item => item.trim()).filter(Boolean),
    format: file.format,
    bytes: file.bytes,
    sha256: file.sha256,
    shotVerdict,
    failureReasons,
  };
}

function formatMarkdownReport(report: Omit<VisualQaReport, 'jsonPath' | 'markdownPath'>): string {
  const lines = [
    `# Visual QA 视觉验收报告`,
    ``,
    `- **报告 ID**：\`${report.id}\``,
    `- **核验时间**：${report.createdAt}`,
    `- **验收结论**：\`${report.verdict}\`（${report.summary}）`,
    `- **目标页面**：\`${report.target}\``,
    `- **关联任务**：\`${report.taskId ?? '-'}\``,
    `- **核验模型**：\`${report.modelId}\`（代理原生直通核对：${report.proxyVerifiedNative ? '已核对' : '未核对'}）`,
    `- **尝试次数**：${report.attempt} / ${report.maxAttempts}`,
    ``,
  ];
  if (report.failureReasons.length > 0) {
    lines.push(`## 未通过 / 未核验项`, ``);
    for (const reason of report.failureReasons) {
      lines.push(`- ${reason}`);
    }
    lines.push(``);
  }
  lines.push(`## 逐视口核验明细`, ``);
  for (const shot of report.shots) {
    lines.push(
      `### ${shot.label} (${shot.viewport.width}×${shot.viewport.height}) — \`${shot.shotVerdict}\``,
      ``,
      `- **文件**：\`${shot.screenshotPath}\``,
      `- **格式 / 大小**：${shot.format.toUpperCase()} / ${shot.bytes} bytes`,
      `- **SHA-256**：\`${shot.sha256}\``,
      `- **运行探针**：load=${shot.loadPassed} · layout=${shot.layoutPassed} · horizontalOverflow=${shot.horizontalOverflow} · consoleErrors=${shot.consoleErrors} · pageErrors=${shot.pageErrors}`,
      `- **原生读图**：nativeVisionVerified=${shot.nativeVisionVerified} · sensitiveInfoChecked=${shot.sensitiveInfoChecked}`,
    );
    if (shot.findings.length > 0) {
      lines.push(`- **核验观察**：`);
      for (const finding of shot.findings) lines.push(`  - ${finding}`);
    }
    lines.push(``);
  }
  if (report.notes) {
    lines.push(`## 补充说明`, ``, report.notes, ``);
  }
  return lines.join('\n');
}

export function recordVisualQa(input: VisualQaRecordInput, now: () => number = Date.now): VisualQaReport {
  const target = input.target.trim();
  const modelId = input.modelId.trim();
  if (!target) throw new Error('target 不能为空');
  if (!modelId) throw new Error('modelId 不能为空');
  if (!Number.isInteger(input.attempt) || input.attempt < 1 || input.attempt > 3) {
    throw new Error('attempt 必须是 1 到 3 之间的整数（视觉验收最多重试 3 次）');
  }
  if (!input.shots.length) throw new Error('至少需要提供 1 张截图的验收记录');
  if (!isAbsolute(input.outputDir)) throw new Error(`outputDir 必须是绝对路径：${input.outputDir}`);

  const shots = input.shots.map(evaluateShot);
  const failureReasons = shots.flatMap(shot => shot.failureReasons);
  const proxyVerifiedNative = input.proxyVerifiedNative !== false;
  if (!proxyVerifiedNative) {
    failureReasons.push('当前模型路由尚未完成原生图片直通核对（或存在代理转译视觉模型风险），暂停记为原生验图通过');
  }

  const hasHardFailure = shots.some(shot => shot.shotVerdict === 'failed');
  const hasUnverified = !proxyVerifiedNative || shots.some(shot => shot.shotVerdict === 'unverified');
  const verdict: VisualQaVerdict = hasHardFailure ? 'failed' : hasUnverified ? 'unverified' : 'passed';

  const summary = verdict === 'passed'
    ? `全部 ${shots.length} 组视口截图通过 DOM/控制台探针与当前模型原生读图核验`
    : verdict === 'unverified'
      ? `已采集并校验 ${shots.length} 组截图文件，但缺少原生读图核验结论，暂不记为通过`
      : `${shots.filter(s => s.shotVerdict === 'failed').length}/${shots.length} 组视口存在失败项，需修复后重试（最多 3 次）`;

  const createdAt = new Date(now()).toISOString();
  const id = `vqa-${randomUUID().slice(0, 8)}`;
  const stamp = createdAt.replace(/[:.]/g, '-');
  mkdirSync(input.outputDir, { recursive: true });
  const jsonPath = join(input.outputDir, `visual-qa-${stamp}-${id}.json`);
  const markdownPath = join(input.outputDir, `visual-qa-${stamp}-${id}.md`);

  const base = {
    id,
    schemaVersion: 1 as const,
    createdAt,
    target,
    taskId: input.taskId?.trim() || null,
    modelId,
    proxyVerifiedNative,
    attempt: input.attempt,
    maxAttempts: 3 as const,
    verdict,
    summary,
    failureReasons,
    notes: input.notes?.trim() || null,
    shots,
  };

  const report: VisualQaReport = { ...base, jsonPath, markdownPath };
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), { encoding: 'utf8', flag: 'wx' });
  writeFileSync(markdownPath, formatMarkdownReport(base), { encoding: 'utf8', flag: 'wx' });
  return report;
}

const SHOT_SCHEMA = Type.Object({
  label: Type.String({ minLength: 1, description: '视口或页面标识，例如 desktop-1280x800 或 mobile-375x812' }),
  screenshot_path: Type.String({ minLength: 1, description: '本地截图文件绝对路径' }),
  width: Type.Integer({ minimum: 1 }),
  height: Type.Integer({ minimum: 1 }),
  load_passed: Type.Boolean(),
  layout_passed: Type.Boolean(),
  horizontal_overflow: Type.Boolean(),
  console_errors: Type.Integer({ minimum: 0 }),
  page_errors: Type.Integer({ minimum: 0 }),
  native_vision_verified: Type.Boolean({ description: '当前模型是否已直接读取原图并完成核验' }),
  sensitive_info_checked: Type.Boolean({ description: '是否已核查画面无密码、密钥、个人敏感信息泄露' }),
  findings: Type.Array(Type.String(), { description: '具体的视觉与 DOM 检查发现' }),
});

export function registerVisualQaTool(pi: ExtensionAPI, defaultOutputRoot: string): void {
  pi.registerTool({
    name: 'visual_qa_record',
    label: 'Record Visual QA Evidence',
    description: '核验本地真实截图文件（魔数/大小/SHA-256），结合 DOM/控制台探针与当前模型原生读图结论，生成结构化 Visual QA JSON 与 Markdown 证据报告（可直接作为 goal_review_submit 的 evidence 路径）。存在控制台报错、横向溢出、未查敏感信息或未原生读图时自动拒绝判为 passed。',
    parameters: Type.Object({
      target: Type.String({ minLength: 1, description: '被验收的页面 URL 或本地 HTML 路径' }),
      task_id: Type.Optional(Type.String({ minLength: 1 })),
      model_id: Type.String({ minLength: 1, description: '实际执行原生读图的当前模型标识' }),
      attempt: Type.Integer({ minimum: 1, maximum: 3, description: '当前验收轮次（1-3）' }),
      output_dir: Type.Optional(Type.String({ minLength: 1, description: '可选证据输出绝对目录；默认按日期落在工作台视觉验收目录' })),
      proxy_verified_native: Type.Optional(Type.Boolean({ description: '是否已确认当前模型路由不会由代理转译额外视觉模型；默认 true，不确定时传 false' })),
      notes: Type.Optional(Type.String({ maxLength: 2000 })),
      shots: Type.Array(SHOT_SCHEMA, { minItems: 1, maxItems: 10 }),
    }),
    async execute(_id, p) {
      const dateFolder = new Date().toISOString().slice(0, 10);
      const outputDir = p.output_dir?.trim() || join(defaultOutputRoot, dateFolder);
      const report = recordVisualQa({
        target: p.target,
        taskId: p.task_id,
        modelId: p.model_id,
        attempt: p.attempt,
        outputDir,
        proxyVerifiedNative: p.proxy_verified_native,
        notes: p.notes,
        shots: p.shots.map(shot => ({
          label: shot.label,
          screenshotPath: shot.screenshot_path,
          viewport: { width: shot.width, height: shot.height },
          loadPassed: shot.load_passed,
          layoutPassed: shot.layout_passed,
          horizontalOverflow: shot.horizontal_overflow,
          consoleErrors: shot.console_errors,
          pageErrors: shot.page_errors,
          nativeVisionVerified: shot.native_vision_verified,
          sensitiveInfoChecked: shot.sensitive_info_checked,
          findings: shot.findings,
        })),
      });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(report, null, 2) }],
        details: report,
      };
    },
  });
}
