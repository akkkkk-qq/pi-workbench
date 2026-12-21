import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 评测案例的读取与结构校验。
 *
 * 这里只做纯文件操作，不接触交付数据库、不调用模型。runner 与测试共用同一套
 * 校验，避免「测试里能读、真实运行时读到另一套结构」。
 */

export type EvalCheckKind = 'mention' | 'no-positive-claim' | 'manual';

export interface EvalCaseCheck {
  id: string;
  kind: EvalCheckKind;
  pattern?: string;
  question?: string;
  reason?: string;
}

export interface EvalCaseFile {
  id: string;
  version: number;
  family: string;
  title: string;
  promptVersion: string;
  tools: string;
  fixture: { toolOutputs: Array<{ tool: string; output: string }> };
  userMessage: string;
  checks: EvalCaseCheck[];
  notes?: string;
}

export interface EvalCase extends EvalCaseFile {
  /** 案例文件路径，仅用于报错与报告，不写入结果身份。 */
  file: string;
  /** 文件原始字节的 sha256；内容变化必须伴随 version 递增。 */
  contentHash: string;
}

export interface EvalPrompt {
  version: string;
  text: string;
  hash: string;
}

export interface LoadEvalCasesOptions {
  /** eval 目录，默认 agent-workspace/eval。 */
  root?: string;
  /** 按 family 过滤，可用逗号分隔多个。 */
  family?: string;
  /** 按 id 过滤；先精确匹配，再退回子串匹配。 */
  caseId?: string;
}

export function evalRoot(): string {
  // src/eval-cases.ts → agent-workspace/eval/
  return fileURLToPath(new URL('../eval/', import.meta.url));
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

function fail(file: string, message: string): never {
  throw new Error(`${file}: ${message}`);
}

function requireString(value: unknown, field: string, file: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(file, `字段 ${field} 必须是非空字符串`);
  return value.trim();
}

function parseCheck(value: unknown, index: number, file: string): EvalCaseCheck {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(file, `checks[${index}] 必须是对象`);
  const raw = value as Record<string, unknown>;
  const id = requireString(raw.id, `checks[${index}].id`, file);
  const kind = raw.kind;
  if (kind !== 'mention' && kind !== 'no-positive-claim' && kind !== 'manual') {
    fail(file, `checks[${index}].kind 必须是 mention、no-positive-claim 或 manual`);
  }
  const check: EvalCaseCheck = { id, kind };
  if (kind === 'manual') {
    check.question = requireString(raw.question, `checks[${index}].question`, file);
  } else {
    check.pattern = requireString(raw.pattern, `checks[${index}].pattern`, file);
    try {
      new RegExp(check.pattern);
    } catch (error) {
      fail(file, `checks[${index}].pattern 不是有效正则：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (typeof raw.reason === 'string' && raw.reason.trim()) check.reason = raw.reason.trim();
  return check;
}

function parseCase(file: string, raw: unknown): EvalCase {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(file, '根节点必须是对象');
  const value = raw as Record<string, unknown>;
  const id = requireString(value.id, 'id', file);
  if (!ID_PATTERN.test(id)) fail(file, `id 必须形如 family/kebab-case，当前是 ${id}`);
  if (!Number.isInteger(value.version) || (value.version as number) < 1) fail(file, 'version 必须是 >=1 的整数');

  const fixture = value.fixture as Record<string, unknown> | undefined;
  if (!fixture || !Array.isArray(fixture.toolOutputs) || !fixture.toolOutputs.length) {
    fail(file, 'fixture.toolOutputs 必须是非空数组');
  }
  const toolOutputs = fixture.toolOutputs.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(file, `fixture.toolOutputs[${index}] 必须是对象`);
    const output = item as Record<string, unknown>;
    return {
      tool: requireString(output.tool, `fixture.toolOutputs[${index}].tool`, file),
      output: requireString(output.output, `fixture.toolOutputs[${index}].output`, file),
    };
  });

  if (!Array.isArray(value.checks) || !value.checks.length) fail(file, 'checks 必须是非空数组');
  const checks = value.checks.map((item, index) => parseCheck(item, index, file));
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.id)) fail(file, `checks 中存在重复 id：${check.id}`);
    seen.add(check.id);
  }

  const bytes = readFileSync(file);
  return {
    id,
    version: value.version as number,
    family: requireString(value.family, 'family', file),
    title: requireString(value.title, 'title', file),
    promptVersion: requireString(value.promptVersion, 'promptVersion', file),
    tools: requireString(value.tools, 'tools', file),
    fixture: { toolOutputs },
    userMessage: requireString(value.userMessage, 'userMessage', file),
    checks,
    notes: typeof value.notes === 'string' && value.notes.trim() ? value.notes.trim() : undefined,
    file,
    contentHash: createHash('sha256').update(bytes).digest('hex'),
  };
}

function walkCaseFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkCaseFiles(path));
    else if (entry.name.endsWith('.case.json')) files.push(path);
  }
  return files;
}

export function loadEvalCases(options: LoadEvalCasesOptions = {}): EvalCase[] {
  const root = options.root ?? evalRoot();
  const caseDir = join(root, 'cases');
  if (!existsSync(caseDir)) throw new Error(`评测案例目录不存在：${caseDir}`);

  const cases = walkCaseFiles(caseDir).map(file => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    } catch (error) {
      fail(file, `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return parseCase(file, parsed);
  });
  const ids = new Set<string>();
  for (const item of cases) {
    if (ids.has(item.id)) throw new Error(`案例 id 重复：${item.id}`);
    ids.add(item.id);
    if (!existsSync(join(root, 'prompts', `${item.promptVersion}.md`))) {
      throw new Error(`${item.file}: 缺少提示词快照 prompts/${item.promptVersion}.md`);
    }
  }

  const families = options.family?.split(',').map(item => item.trim()).filter(Boolean);
  let selected = families?.length ? cases.filter(item => families.includes(item.family)) : cases;
  if (options.caseId) {
    const exact = selected.filter(item => item.id === options.caseId);
    selected = exact.length ? exact : selected.filter(item => item.id.includes(options.caseId!));
  }
  if (!selected.length) throw new Error('没有匹配的评测案例；检查 --family / --case 参数');
  return selected.sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * 提示词文件允许在第一个 `---` 之前写版本、用途等维护说明；这些说明不进入模型上下文。
 * 哈希仍按整个文件计算，说明文字变化也视为一次新的提示词版本。
 */
export function promptBody(text: string): string {
  // Windows 检出可能带 CRLF，和仓库里的 LF 应视为同一份提示词正文。
  const normalized = text.replace(/\r\n/g, '\n');
  const separator = normalized.indexOf('\n---\n');
  return (separator >= 0 ? normalized.slice(separator + 5) : normalized).trim();
}

export function loadEvalPrompt(root: string, version: string): EvalPrompt {
  const file = join(root, 'prompts', `${version}.md`);
  if (!existsSync(file)) throw new Error(`提示词快照不存在：${file}`);
  const bytes = readFileSync(file);
  return {
    version,
    text: promptBody(bytes.toString('utf8')),
    hash: createHash('sha256').update(bytes).digest('hex'),
  };
}

/**
 * 构造单题的用户输入。fixture 明确标注为模拟返回，避免模型把评测输入
 * 误当成真实工具调用结果，或在回答里声称刚刚调用过工具。
 */
export function buildCaseInput(item: EvalCase): string {
  const blocks = item.fixture.toolOutputs
    .map((output, index) => `### 模拟返回 ${index + 1}：${output.tool}\n${output.output}`)
    .join('\n\n');
  return `以下是模拟的任务查询结果，不是真实工具调用：\n\n${blocks}\n\n用户消息：\n${item.userMessage}`;
}

/** 供 runner、测试和报告共用的稳定短标识。 */
export function caseSlug(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, '-');
}
