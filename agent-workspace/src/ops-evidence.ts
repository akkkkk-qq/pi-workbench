import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { gradeAssertions, type GradeResult } from './eval-grade.ts';
import type { EvalCase } from './eval-cases.ts';
import { buildPrototype, interactivePreview, sampleFromWorkbenchCase, samplesFromCase, trackOf } from './ops-prototype.ts';
import { matchesWorkbenchCaseHash, parseWorkbenchCaseId, workbenchGradeToEvalGrade } from './ops-workbench.ts';
import { gradeWorkbench, type CaseEvidence } from './workbench-eval-grade.ts';

export function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}
export function saveJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}
export function loadJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export interface Arm {
  caseId: string; caseHash: string; arm: 'control' | 'trial'; round: number;
  call: number; answer: string; system: string; input: string; grade: GradeResult;
  /** 工作台实操题完整证据快照相对路径，用于离线重算工具动作与终答得分。 */
  workbenchEvidence?: string;
}
export interface Opinion { choice: 'A' | 'B' | 'tie' | 'uncertain'; reason: string }
export interface Comparison {
  caseId: string; round: number; call: number; order: ['control', 'trial'] | ['trial', 'control']; opinion: Opinion;
}
export interface Plan {
  caseId: string; hypothesis: string; prediction: string;
  method: 'repeat' | 'instruction' | 'evidence-first'; instruction: string;
  /** 基于历史失败脱敏轨迹定位的具体错因（可选，兼容早期记录）。 */
  rootCause?: string;
}
export interface Experiment {
  schemaVersion: 1; id: string; state: 'incomplete' | 'awaiting_review' | 'no_candidates';
  model: string; judgeModel: string; maxCalls: number; seconds: number; startedAt: string;
  calls: number; plan?: Plan; guard?: string; arms: Arm[]; comparisons: Comparison[]; stop?: string;
}

// 扫描生成器控制的固定目录。回放不跟随符号链接，也不执行快照里的任意路径或正则。
function filesUnder(dir: string, prefix = ''): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (['manifest.json', 'decision.json'].includes(name)) continue;
    if (entry.isDirectory()) files.push(...filesUnder(dir, name));
    else if (entry.isFile()) files.push(name);
    else throw Error('证据目录包含非普通文件');
  }
  return files.sort();
}
export function sealEvidence(dir: string): void {
  const files = Object.fromEntries(filesUnder(dir).map(name => [name, digest(readFileSync(join(dir, name)))]));
  saveJson(join(dir, 'manifest.json'), { version: 1, files });
}
export function evidenceDir(parent: string, id: string): string {
  if (!/^ops-[a-zA-Z0-9-]{8,90}$/.test(id)) throw Error('实验 ID 无效');
  const dir = join(parent, id);
  const rel = relative(realpathSync(parent), realpathSync(dir));
  if (rel !== id || lstatSync(dir).isSymbolicLink()) throw Error('实验目录越界');
  return dir;
}
export function replay(dir: string, cases: EvalCase[]) {
  if (!lstatSync(join(dir, 'manifest.json')).isFile()) throw Error('缺少普通清单文件');
  const manifest = loadJson<{version: number; files: Record<string, string>}>(join(dir, 'manifest.json'));
  const names = filesUnder(dir);
  if (manifest.version !== 1 || JSON.stringify(names) !== JSON.stringify(Object.keys(manifest.files).sort())) throw Error('证据清单不匹配');
  for (const name of names) {
    if (digest(readFileSync(join(dir, name))) !== manifest.files[name]) throw Error(`证据摘要不匹配 ${name}`);
  }
  const exp = loadJson<Experiment>(join(dir, 'experiment.json'));
  if (exp.schemaVersion !== 1) throw Error('实验格式未知');
  const inManifest = (relPath: string) =>
    !isAbsolute(relPath) && !relPath.split(/[\\/]/).includes('..') && names.includes(relPath.split(sep).join('/'));
  for (const arm of exp.arms) {
    if (!inManifest(arm.answer)) throw Error('回答不在证据清单内');
    const answerText = readFileSync(join(dir, arm.answer), 'utf8');
    if (arm.workbenchEvidence) {
      if (!inManifest(arm.workbenchEvidence)) throw Error('实操证据不在证据清单内');
      const rawId = parseWorkbenchCaseId(arm.caseId);
      if (!rawId || !matchesWorkbenchCaseHash(rawId, arm.caseHash)) throw Error(`本机实操用例版本与实验不同，无法回放 ${arm.caseId}`);
      const evidence = loadJson<CaseEvidence>(join(dir, arm.workbenchEvidence));
      if (evidence.id !== rawId || evidence.answer !== answerText) throw Error(`实操证据与原回答不一致 ${arm.caseId}`);
      const actual = workbenchGradeToEvalGrade(gradeWorkbench(evidence));
      if (JSON.stringify(actual) !== JSON.stringify(arm.grade)) throw Error(`规则回放与原结果不同 ${arm.caseId}`);
      continue;
    }
    const item = cases.find(item => item.id === arm.caseId && item.contentHash === arm.caseHash);
    if (!item) throw Error(`本机用例版本与实验不同，无法回放 ${arm.caseId}`);
    const actual = gradeAssertions(item, answerText);
    if (JSON.stringify(actual) !== JSON.stringify(arm.grade)) throw Error(`规则回放与原结果不同 ${arm.caseId}`);
  }
  return { id: exp.id, state: exp.state, checkedFiles: names.length, replayedAnswers: exp.arms.length };
}

// 补丁只新增独立原型：确定性策略、实验输入、未参与实验的新输入和离线测试。
// 模型回答留在实验目录作为证据，不进入原型。
function writePrototype(dir: string, exp: Experiment, extra: string): string {
  const prefix = `agent-workspace/eval/proposals/${exp.id}`;
  const folder = join(dir, 'prototype');
  mkdirSync(folder);
  const track = trackOf(exp.plan!.caseId);
  const samples = [['case-target.json', exp.plan!.caseId], ['case-guard.json', exp.guard ?? '']].flatMap(([name, id]) => {
    if (!id) return [];
    if (track === 'workbench') {
      const sample = sampleFromWorkbenchCase(id);
      return sample ? [sample] : [];
    }
    const snapshot = loadJson<{case: EvalCase}>(join(dir, name));
    const sample = samplesFromCase(id, snapshot.case.fixture.toolOutputs.map(output => output.output).join('\n'));
    return sample ? [sample] : [];
  });
  const built = buildPrototype(track, samples);
  const extraFiles: Record<string, string> = {};
  if (track === 'workbench' && exp.plan!.method === 'instruction' && exp.plan!.instruction.trim()) {
    extraFiles['candidate-policy-rule.md'] = `# 候选协调提示词规则（${exp.id}）\n\n目标用例：\`${exp.plan!.caseId}\`\n交叉检查用例：\`${exp.guard ?? '-'}\`\n\n## 待审补充规则\n\n${exp.plan!.instruction.trim()}\n\n> 人工复核目标题与交叉题无退步后，可按需合入 \`src/coordination-policy.ts\`。\n`;
  }
  const data: Record<string, string> = {'experiment-plan.json':JSON.stringify(exp.plan,null,2), ...extraFiles, ...built.files};
  let patch = '';
  for (const [name, text] of Object.entries(data)) {
    writeFileSync(join(folder,name), text, {flag:'wx'});
    const path = `${prefix}/${name}`, lines = text.replace(/\n$/, '').split('\n');
    patch += [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => `+${line}`), ''].join('\n');
  }
  writeFileSync(join(dir,'candidate.patch'), patch, {flag:'wx'});
  writeFileSync(join(dir,'draft-pr.md'), `# ${exp.plan!.caseId} 实验原型\n\n${exp.plan!.hypothesis}\n\n实验 ${exp.id} 采用 ${exp.plan!.method}。候选策略是确定性代码，可换输入运行；对照回答、规则结果与盲评理由见 proposal.md。\n\n在 agent-workspace 中验证原型\n\n\`\`\`bash\nnode --test eval/proposals/${exp.id}/samples.test.mjs\n\`\`\`\n\n\`holdout.json\` 是实验之后新增的输入，没有参与过模型实验。审阅时可修改 \`samples.json\` 或补一份同样形状的 JSON 再运行测试。请核对目标题及交叉检查题的原始回答，记录采纳或退回的理由。\n`, {flag:'wx'});
  return interactivePreview(built, samples, extra);
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[ch]!));
export function writeProposal(dir: string, exp: Experiment): void {
  const lines = [`# 实验提案 ${exp.id}`, '', `状态：${exp.state}。模型调用 ${exp.calls}/${exp.maxCalls}。`, ''];
  if (exp.plan) {
    if (exp.plan.rootCause) lines.push(`## ${exp.plan.caseId}`, '', `根因定位：${exp.plan.rootCause}`, '', `假设：${exp.plan.hypothesis}`, '', `预期观察：${exp.plan.prediction}`, '', `实验方法：${exp.plan.method}。交叉检查用例：${exp.guard ?? '未运行'}。`, '');
    else lines.push(`## ${exp.plan.caseId}`, '', `假设：${exp.plan.hypothesis}`, '', `预期观察：${exp.plan.prediction}`, '', `实验方法：${exp.plan.method}。交叉检查用例：${exp.guard ?? '未运行'}。`, '');
    if (exp.plan.method === 'instruction') lines.push('候选提示词见 [candidate.md](candidate.md)。', '');
  }
  if (exp.stop) lines.push(`停止原因：${exp.stop}`, '');
  for (const arm of exp.arms) {
    const failed = arm.workbenchEvidence ? arm.grade.assertions.filter(a => a.status === 'fail').map(a => a.id) : [];
    const suffix = failed.length ? ` · 未过：${failed.join('；')}` : '';
    lines.push(`- ${arm.caseId} · 第 ${arm.round} 轮 · ${arm.arm} · 规则${arm.grade.hardPass ? '通过' : '失败'} · [回答](${arm.answer}) · [调用轨迹](calls/${arm.call}/trace.json)${suffix}`);
  }
  lines.push('', '## 盲评意见', '');
  for (const pair of exp.comparisons) {
    const {choice, reason} = pair.opinion;
    const result = choice === 'A' ? pair.order[0] : choice === 'B' ? pair.order[1] : choice;
    lines.push(`- ${pair.caseId} 第 ${pair.round} 轮：${result}。${reason}`);
  }
  lines.push('', '## 采纳前复核', '', '对照原题逐条复核两组回答，检查候选方案有无损害另一题。模型偏好与硬断言分别记录，人工采纳须另行登记。', '');
  if (exp.state === 'awaiting_review') {
    lines.push('本地审阅材料含 [PR 草稿](draft-pr.md)、[原型补丁](candidate.patch) 和 [对照预览](preview.html)。', '');
  }
  writeFileSync(join(dir, 'proposal.md'), lines.join('\n'), {flag:'wx'});
  const rows = exp.arms.map(arm => {
    let toolLine = '';
    const traceFile = join(dir, `calls/${arm.call}/trace.json`);
    if (arm.workbenchEvidence && existsSync(traceFile)) {
      const tr = loadJson<{ toolsUsed?: string[] }>(traceFile);
      if (Array.isArray(tr.toolsUsed)) toolLine = `<p><strong>工具轨迹：</strong>${escapeHtml(tr.toolsUsed.join(' → ') || '无')}</p>`;
    }
    return `<article><h2>${escapeHtml(arm.caseId)} · ${arm.arm} · ${arm.round}</h2>${toolLine}<p>${escapeHtml(readFileSync(join(dir, arm.answer), 'utf8'))}</p></article>`;
  });
  // 待审实验给出可交互原型；未完成的运行只保留回答对照，避免把半成品当成可运行产物。
  const preview = exp.state === 'awaiting_review' ? writePrototype(dir, exp, `<h1>实验回答</h1>${rows.join('\n')}`) : null;
  writeFileSync(join(dir, 'preview.html'), preview ?? `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>实验对照</title><style>body{max-width:74ch;margin:3rem auto;padding:0 1rem;font:17px/1.6 system-ui}article{border-top:1px solid #aaa}h2{font-size:1.1em}p{white-space:pre-wrap}</style><h1>实验对照</h1>${rows.join('\n')}</html>`, {flag:'wx'});
}
