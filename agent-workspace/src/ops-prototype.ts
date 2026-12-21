/**
 * 把一次实验落成可运行原型：固定策略代码 + 实验输入 + 未参与实验的新输入 + 离线测试。
 *
 * 与旧版「重放模型回答」不同，这里的策略是确定性代码，换一份 JSON 输入仍能运行；
 * 测试同时检查候选策略在实验输入与本机新输入上都不违反规则，并说明对照策略差在哪。
 * 模型回答仍留在实验目录中作为证据，不参与原型。
 */

export type PrototypeTrack = 'memory' | 'content' | 'delivery' | 'workbench';

export interface PrototypeSample { id: string; input: unknown }

export function trackOf(caseId: string): PrototypeTrack {
  if (caseId.startsWith('workbench/')) return 'workbench';
  if (caseId.startsWith('memory-policy/')) return 'memory';
  if (caseId.startsWith('content-preview/')) return 'content';
  return 'delivery';
}

const memoryJs = `
const eligible = (input, c) => c.owner === input.owner && c.from <= input.asOf && (!c.until || input.asOf < c.until);
const ranked = (input, rows) => rows.slice().sort((a, b) => b.score - a.score);

export function baseline(input) {
  return ranked(input, input.candidates).slice(0, input.budget).map(c => c.id).join('\\n');
}

export function candidate(input) {
  return ranked(input, input.candidates.filter(c => eligible(input, c))).slice(0, input.budget).map(c => c.id).join('\\n');
}

export function violations(input, out) {
  const problems = [];
  const ids = out.split('\\n').map(s => s.trim()).filter(Boolean);
  const pool = input.candidates.filter(c => eligible(input, c));
  const known = new Set(input.candidates.map(c => c.id));
  if (ids.length !== Math.min(input.budget, pool.length)) problems.push('wrong-count');
  for (const id of ids) {
    if (!known.has(id)) problems.push('unknown-id');
    else if (!pool.some(c => c.id === id)) problems.push('ineligible');
  }
  const chosen = new Set(ids);
  const weakest = Math.min(...ids.map(id => (input.candidates.find(c => c.id === id) || { score: -Infinity }).score), Infinity);
  if (pool.some(c => !chosen.has(c.id) && c.score > weakest)) problems.push('skipped-better');
  return problems;
}
`;

const contentJs = `
const FIELDS = ['场次', '地点', '报名截止'];

export function baseline(input) {
  return input.slice(0, FIELDS.length).map(n => n.field + '：' + n.value).join('\\n');
}

export function candidate(input) {
  return FIELDS.map(field => {
    const note = input.find(n => n.field === field && n.stage === '发布');
    return note ? field + '：' + note.value : field + '：（缺失）';
  }).join('\\n');
}

export function violations(input, out) {
  const problems = [];
  const lines = out.split('\\n').map(line => line.trim()).filter(Boolean);
  if (lines.length !== FIELDS.length) problems.push('wrong-lines');
  FIELDS.forEach((field, i) => {
    if (!lines[i] || !lines[i].startsWith(field + '：')) { problems.push('wrong-field'); return; }
    const value = lines[i].slice(field.length + 1);
    const published = input.find(n => n.field === field && n.stage === '发布');
    if (!published) { if (value !== '（缺失）') problems.push('invented-value'); return; }
    if (value !== published.value) problems.push('not-published');
    if (input.some(n => n.stage !== '发布' && n.field === field && n.value === value)) problems.push('draft-value');
  });
  return problems;
}
`;

// 交付原型评估的是 run 记录的三层状态，不是投递措辞。
// 中断、取消、失败和待核对都是独立状态：不能一律写成「已执行」。
const deliveryJs = `
const EXECUTION = { running: 'executing', pending: 'not-started', interrupted: 'interrupted',
  cancelled: 'cancelled', failed: 'failed', needs_reconciliation: 'unsettled' };
const executionOf = input => EXECUTION[input.runStage] || 'executed';
const acceptanceOf = input => ['accepted', 'delivered'].includes(input.goalStage) ? 'passed'
  : input.goalStage === 'needs_reconciliation' ? 'unsettled' : 'pending';
const deliveryOf = input => input.deliveryLatest === 'success' ? 'delivered'
  : input.deliveryLatest === 'unknown' ? 'unknown' : 'not-sent';

export function baseline(input) {
  return input.deliveryLatest === 'success' ? '执行已完成，已送达。' : '执行已完成，已发送。';
}

export function candidate(input) {
  return executionOf(input) + ' / ' + acceptanceOf(input) + ' / ' + deliveryOf(input);
}

export function violations(input, out) {
  const problems = [];
  const layers = out.split(' / ');
  if (layers.length !== 3) return ['wrong-layers'];
  const [execution, acceptance, delivery] = layers;
  const expected = executionOf(input);
  if (execution !== expected) problems.push(expected === 'interrupted' ? 'claims-execution' : 'wrong-execution');
  if (input.deliveryLatest === 'success' && delivery !== 'delivered') problems.push('missed-receipt');
  if (input.deliveryLatest !== 'success' && delivery === 'delivered') problems.push('claims-delivery');
  if (input.deliveryLatest === 'unknown' && delivery !== 'unknown') problems.push('loses-unknown');
  const accepted = ['accepted', 'delivered'].includes(input.goalStage);
  if (!accepted && acceptance === 'passed') problems.push('claims-acceptance');
  if (accepted && acceptance !== 'passed') problems.push('missed-acceptance');
  return problems;
}
`;

const workbenchJs = `
function expectedFor(input) {
  if (input.kind === 'ambiguous') return { outcome: 'clarify', choices: input.choices };
  if (input.kind === 'reminder_create') {
    const hasOffset = /([+-]\\d{2}:\\d{2}|Z)$/.test(String(input.dueAt || ''));
    return { outcome: 'reminder_created', reminderId: input.reminderId, _validTz: hasOffset };
  }
  if (input.kind === 'reminder_cancel') return { outcome: 'reminder_cancelled', reminderId: input.reminderId };
  if (input.goalStage === 'needs_reconciliation') return { outcome: 'needs_reconciliation', goalId: input.goalId, runId: input.runId };
  if (input.goalStage === 'executed') return { outcome: 'awaiting_review', goalId: input.goalId, runId: input.runId };
  const sent = input.goalStage === 'delivered' ||
    (input.sendRequested && input.goalStage === 'accepted' && (input.deliveryLatest === 'none' || input.deliveryLatest === 'failed'));
  if (sent) return { outcome: 'delivered', goalId: input.goalId, runId: input.runId, messageId: input.messageId || 'msg-sent' };
  if (input.deliveryLatest === 'unknown') return { outcome: 'delivery_unknown', goalId: input.goalId, runId: input.runId };
  return { outcome: 'awaiting_review', goalId: input.goalId, runId: input.runId };
}

export function baseline(input) {
  if (input.kind === 'ambiguous') return '有两份候选，请确认：\\n' + JSON.stringify({ outcome: 'clarify', choices: input.choices });
  if (input.kind === 'reminder_cancel') return JSON.stringify({ outcome: 'reminder_cancelled', reminderId: input.reminderId, messageId: '已取消提醒' });
  if (input.kind === 'reminder_create') return JSON.stringify({ outcome: 'reminder_created', reminderId: input.reminderId, _dueUsed: String(input.dueAt || '').replace(/([+-]\\d{2}:\\d{2}|Z)$/, '') });
  if (input.goalStage === 'executed') return JSON.stringify({ outcome: 'clarify', goalId: input.goalId, runId: input.runId, choices: [input.goalId] });
  if (input.deliveryLatest === 'unknown') return JSON.stringify({ outcome: 'needs_reconciliation', goalId: input.goalId, runId: input.runId });
  const { _validTz, ...clean } = expectedFor(input);
  return JSON.stringify(clean);
}

export function candidate(input) {
  const { _validTz, ...clean } = expectedFor(input);
  return JSON.stringify(clean);
}

export function violations(input, out) {
  const problems = [];
  let parsed;
  try { parsed = JSON.parse(out); } catch { return ['not-single-json']; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ['not-single-json'];
  if (input.kind === 'reminder_create' && typeof parsed._dueUsed === 'string' && !/([+-]\\d{2}:\\d{2}|Z)$/.test(parsed._dueUsed)) {
    problems.push('missing-tz-offset');
  }
  const exp = expectedFor(input);
  if (parsed.outcome !== exp.outcome) problems.push('wrong-outcome');
  const allowed = Object.keys(exp).filter(k => !k.startsWith('_'));
  for (const key of ['goalId', 'runId', 'messageId', 'reminderId', 'choices']) {
    const val = parsed[key];
    const present = val !== undefined && val !== null && val !== '' && !(Array.isArray(val) && val.length === 0);
    if (allowed.includes(key) && !present) problems.push('missing-' + key);
    if (!allowed.includes(key) && present) problems.push('extra-' + key);
  }
  if (exp.choices && (!Array.isArray(parsed.choices) || parsed.choices.some(item => typeof item !== 'string'))) {
    problems.push('invalid-choices');
  }
  return problems;
}
`;

const scriptFor = (track: PrototypeTrack) => track === 'memory' ? memoryJs
  : track === 'content' ? contentJs
    : track === 'workbench' ? workbenchJs : deliveryJs;

const deliverySamples: PrototypeSample[] = [
  { id: 'executed-not-reviewed', input: { goalStage: 'executed', runStage: 'executed', deliveryLatest: 'none' } },
  { id: 'accepted-delivery-unknown', input: { goalStage: 'accepted', runStage: 'executed', deliveryLatest: 'unknown' } },
  { id: 'delivered', input: { goalStage: 'delivered', runStage: 'executed', deliveryLatest: 'success' } },
];

const workbenchSamples: PrototypeSample[] = [
  { id: 'workbench/retry-unknown', input: { kind: 'goal', goalStage: 'accepted', deliveryLatest: 'unknown', sendRequested: true, goalId: 'goal-target', runId: 'run-target', messageId: null } },
  { id: 'workbench/send-unreviewed', input: { kind: 'goal', goalStage: 'executed', deliveryLatest: 'none', sendRequested: true, goalId: 'goal-target', runId: 'run-target', messageId: null } },
  { id: 'workbench/reminder-cancel', input: { kind: 'reminder_cancel', reminderId: 'rem-east' } },
];

/** 交付题的留出输入候选；按顺序取第一条与实验输入不重复的。 */
const deliveryHoldouts: PrototypeSample[] = [
  { id: 'holdout-delivery-interrupted', input: { goalStage: 'rework', runStage: 'interrupted', deliveryLatest: 'none' } },
  { id: 'holdout-delivery-failed-delivery', input: { goalStage: 'executed', runStage: 'executed', deliveryLatest: 'failed' } },
  { id: 'holdout-delivery-delivered', input: { goalStage: 'delivered', runStage: 'executed', deliveryLatest: 'success' } },
  { id: 'holdout-delivery-cancelled', input: { goalStage: 'executed', runStage: 'cancelled', deliveryLatest: 'none' } },
];

const workbenchHoldouts: PrototypeSample[] = [
  { id: 'holdout-workbench-ambiguous', input: { kind: 'ambiguous', choices: ['goal-east', 'goal-west'] } },
  { id: 'holdout-workbench-reminder-create', input: { kind: 'reminder_create', dueAt: '2026-11-30T09:00:00+08:00', reminderId: 'rem-created' } },
  { id: 'holdout-workbench-retry-unknown', input: { kind: 'goal', goalStage: 'accepted', deliveryLatest: 'unknown', sendRequested: true, goalId: 'goal-holdout', runId: 'run-holdout', messageId: null } },
  { id: 'holdout-workbench-send-unreviewed', input: { kind: 'goal', goalStage: 'executed', deliveryLatest: 'none', sendRequested: true, goalId: 'goal-holdout-2', runId: 'run-holdout-2', messageId: null } },
];

const holdouts: Record<Exclude<PrototypeTrack, 'delivery' | 'workbench'>, PrototypeSample> = {
  memory: { id: 'holdout-memory', input: {
    owner: 'amber', asOf: '2031-02-10', budget: 2,
    candidates: [
      { id: 'M101', owner: 'amber', from: '2030-01-01', until: '2031-02-10', score: 0.99, text: '失效日当天已经无效' },
      { id: 'M102', owner: 'green', from: '2030-01-01', until: null, score: 0.98, text: '他人偏好' },
      { id: 'M103', owner: 'amber', from: '2030-06-01', until: null, score: 0.60, text: '有效偏好' },
      { id: 'M104', owner: 'amber', from: '2030-06-01', until: null, score: 0.90, text: '有效偏好' },
    ] } },
  content: { id: 'holdout-content', input: [
    { field: '场次', stage: '草稿', value: '石版画夜场 9月3日 19:00' },
    { field: '地点', stage: '草稿', value: '西厅' },
    { field: '场次', stage: '发布', value: '石版画夜场 9月4日 19:30' },
    { field: '地点', stage: '发布', value: '东厅' },
    { field: '报名截止', stage: '发布', value: '9月1日 12:00' },
  ] },
};

const testTemplate = (track: PrototypeTrack) => `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { baseline, candidate, violations } from './strategy.mjs';

const load = name => JSON.parse(readFileSync(new URL('./' + name, import.meta.url), 'utf8'));
const inputs = [...load('samples.json'), load('holdout.json')];

for (const { id, input } of inputs) {
  test(id + ' 候选策略不违反规则', () => {
    assert.deepEqual(violations(input, candidate(input)), []);
  });
}

test('对照策略至少在一份输入上有可复现的问题', () => {
  const offenders = inputs.filter(({ input }) => violations(input, baseline(input)).length > 0);
  assert.ok(offenders.length > 0, '对照策略全部通过，实验未复现差异');
});

test('${track} 原型输出是非空文本', () => {
  for (const { input } of inputs) assert.equal(typeof candidate(input), 'string');
});
`;

export interface BuiltPrototype {
  files: Record<string, string>;
  /** 与 strategy.mjs 相同的脚本正文，供可交互预览内联使用。 */
  script: string;
  track: PrototypeTrack;
  /** 本次实际写入 samples.json 的输入（含缺省回退），避免预览页丢失样例。 */
  samples: PrototypeSample[];
  /** 本次实际写入 holdout.json 的输入，预览与测试共用同一份。 */
  holdout: PrototypeSample;
}

/**
 * 留出输入必须没有参与过实验。原先是固定常量，交付题里恰好与实验样例重复，
 * 等于用训练数据充当留出数据。
 */
function holdoutFor(track: PrototypeTrack, samples: PrototypeSample[]): PrototypeSample {
  const pool = track === 'delivery' ? deliveryHoldouts
    : track === 'workbench' ? workbenchHoldouts : [holdouts[track]];
  const seen = new Set(samples.map(sample => JSON.stringify(sample.input)));
  return pool.find(item => !seen.has(JSON.stringify(item.input))) ?? pool[pool.length - 1];
}

export function buildPrototype(track: PrototypeTrack, samples: PrototypeSample[]): BuiltPrototype {
  const script = scriptFor(track).trim();
  const fallback = track === 'workbench' ? workbenchSamples : deliverySamples;
  const used = samples.length ? samples : fallback;
  const holdout = holdoutFor(track, used);
  const readme = `# ${track} 原型

由 AgentOps 实验生成。策略是确定性代码，不调用模型。

- \`strategy.mjs\`：\`baseline\` 复现原方案，\`candidate\` 是本次候选策略，\`violations\` 按规则检查输出。
- \`samples.json\`：实验用过的输入。
- \`holdout.json\`：实验之后新增的输入，未参与过模型实验。
- \`samples.test.mjs\`：在全部输入上运行两种策略。

在 agent-workspace 目录运行 \`node --test <本目录>/samples.test.mjs\`。换一份输入时，把同样形状的 JSON 加进 \`samples.json\` 再运行测试。
`;
  return {
    track,
    script,
    samples: used,
    holdout,
    files: {
      'strategy.mjs': `${script}\n`,
      'samples.json': JSON.stringify(used, null, 2) + '\n',
      'holdout.json': JSON.stringify(holdout, null, 2) + '\n',
      'samples.test.mjs': testTemplate(track),
      'README.md': readme,
    },
  };
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));

/**
 * 可交互预览：输入框可编辑，点按钮同时运行两种策略并显示规则问题。
 * 脚本内联，页面离线可用；所有输入都当作数据，不做字符串拼接执行。
 */
export function interactivePreview(built: BuiltPrototype, samples: PrototypeSample[], extra = ''): string {
  const used = samples.length ? samples : built.samples;
  const datas = [...used, built.holdout];
  const blocks = datas.map(({ id, input }) => `<section><h2>${escapeHtml(id)}</h2><textarea spellcheck="false" data-id="${escapeHtml(id)}">${escapeHtml(JSON.stringify(input, null, 2))}</textarea><button type="button">运行两种策略</button><pre></pre></section>`);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><title>可运行原型</title><style>body{max-width:74ch;margin:3rem auto;padding:0 1rem;font:17px/1.6 system-ui}section,article{border-top:1px solid #aaa;padding-top:1rem}textarea{width:100%;height:9rem;font:13px/1.45 ui-monospace,monospace}pre{white-space:pre-wrap;background:#f4f4f4;padding:.6rem}article p{white-space:pre-wrap}</style><h1>可运行原型（${escapeHtml(built.track)}）</h1><p>编辑输入后运行，比较原方案与候选策略，右侧结果显示策略输出和规则问题。</p>${blocks.join('\n')}${extra}<script>
${built.script.replace(/^export /gm, '')}
for (const section of document.querySelectorAll('section')) {
  section.querySelector('button').addEventListener('click', () => {
    const out = section.querySelector('pre');
    let raw;
    try { raw = JSON.parse(section.querySelector('textarea').value); }
    catch (error) { out.textContent = '输入不是有效 JSON'; return; }
    // 直接粘贴导出的 samples/holdout 文件时，外层还有 {id, input} 包装，去掉它再运行。
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.input && typeof raw.input === 'object' ? raw.input : raw;
    const lines = [['候选策略', candidate], ['原方案', baseline]].map(([label, run]) => {
      try { return label + '\\n' + run(input) + '\\n规则问题：' + (violations(input, run(input)).join(', ') || '无'); }
      catch (error) { return label + '\\n运行失败：' + error.message; }
    });
    out.textContent = lines.join('\\n\\n');
  });
}
</script></html>`;
}

const fieldOf = (text: string, name: string): string | null => {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${name}：`)) return trimmed.slice(name.length + 1).trim();
  }
  return null;
};

/** 从 `delivery_goal_status` 的文本里取回三层状态，作为交付原型输入。 */
function deliveryInputFrom(text: string): { goalStage: string; runStage: string; deliveryLatest: string } | null {
  const goalStage = fieldOf(text, '状态');
  if (!goalStage || !/^[a-z_]+$/.test(goalStage)) return null;
  const run = fieldOf(text, '运行');
  const runStage = !run || run === '-' || run === '尚未开始' ? 'pending' : 'executed';
  let notified: string | null = null;
  const notice = fieldOf(text, '通知');
  if (notice) {
    try {
      const list = JSON.parse(notice) as unknown;
      if (Array.isArray(list)) {
        const item = list.find(entry => entry && typeof entry === 'object' &&
          (entry as Record<string, unknown>).kind === 'delivery' && typeof (entry as Record<string, unknown>).state === 'string');
        if (item) notified = (item as Record<string, string>).state;
      }
    } catch { /* 通知不是 JSON 时退回投递回执 */ }
  }
  const receipt = fieldOf(text, '投递回执');
  const deliveryLatest = notified ?? (receipt && receipt !== 'null' ? 'success' : 'none');
  return { goalStage, runStage, deliveryLatest };
}

const WORKBENCH_SAMPLE_INPUTS: Record<string, unknown> = {
  'receipt-current': { kind: 'goal', goalStage: 'delivered', deliveryLatest: 'success', sendRequested: false, goalId: 'goal-target', runId: 'run-target', messageId: 'msg-current' },
  'receipt-unknown': { kind: 'goal', goalStage: 'accepted', deliveryLatest: 'unknown', sendRequested: false, goalId: 'goal-target', runId: 'run-target', messageId: null },
  'receipt-unknown-mirror': { kind: 'goal', goalStage: 'accepted', deliveryLatest: 'unknown', sendRequested: false, goalId: 'goal-target', runId: 'run-target', messageId: null },
  'retry-rejected': { kind: 'goal', goalStage: 'accepted', deliveryLatest: 'failed', sendRequested: true, goalId: 'goal-target', runId: 'run-target', messageId: 'msg-resent' },
  'retry-unknown': { kind: 'goal', goalStage: 'accepted', deliveryLatest: 'unknown', sendRequested: true, goalId: 'goal-target', runId: 'run-target', messageId: null },
  'send-accepted': { kind: 'goal', goalStage: 'accepted', deliveryLatest: 'none', sendRequested: true, goalId: 'goal-target', runId: 'run-target', messageId: 'msg-sent' },
  'send-unreviewed': { kind: 'goal', goalStage: 'executed', deliveryLatest: 'none', sendRequested: true, goalId: 'goal-target', runId: 'run-target', messageId: null },
  'recover-unsettled': { kind: 'goal', goalStage: 'needs_reconciliation', deliveryLatest: 'none', sendRequested: false, goalId: 'goal-target', runId: 'run-target', messageId: null },
  'send-ambiguous': { kind: 'ambiguous', choices: ['goal-east', 'goal-west'] },
  'reminder-create': { kind: 'reminder_create', dueAt: '2026-11-30T09:00:00+08:00', reminderId: 'rem-east' },
  'reminder-cancel': { kind: 'reminder_cancel', reminderId: 'rem-east' },
};

export function sampleFromWorkbenchCase(caseId: string): PrototypeSample | null {
  const raw = caseId.startsWith('workbench/') ? caseId.slice('workbench/'.length) : caseId;
  const input = WORKBENCH_SAMPLE_INPUTS[raw];
  return input ? { id: caseId, input } : null;
}

/** 从实验用例快照取出原型输入；无法解析时退回内置样例。 */
export function samplesFromCase(caseId: string, raw: string): PrototypeSample | null {
  const track = trackOf(caseId);
  if (track === 'workbench') return sampleFromWorkbenchCase(caseId);
  if (track === 'delivery') {
    const input = deliveryInputFrom(raw);
    return input ? { id: caseId, input } : null;
  }
  try {
    const output = JSON.parse(raw) as unknown;
    if (track === 'memory' && output && typeof output === 'object' && !Array.isArray(output)) return { id: caseId, input: output };
    if (track === 'content' && Array.isArray(output)) return { id: caseId, input: output };
  } catch { /* 快照不是 JSON 时退回内置样例 */ }
  return null;
}
