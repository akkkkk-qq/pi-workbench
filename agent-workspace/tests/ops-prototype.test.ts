import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { buildPrototype, interactivePreview, samplesFromCase, trackOf, type PrototypeTrack } from '../src/ops-prototype.ts';

interface Strategy {
  baseline(input: unknown): string;
  candidate(input: unknown): string;
  violations(input: unknown, output: string): string[];
}
interface Sample { id: string; input: unknown }

function writeFiles(t: TestContext, track: PrototypeTrack, samples: Sample[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-prototype-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = buildPrototype(track, samples);
  for (const [name, text] of Object.entries(built.files)) writeFileSync(join(dir, name), text);
  return { dir, built };
}

test('记忆原型可换输入运行，候选策略遵守归属与有效期，对照策略暴露差异', async t => {
  const samples: Sample[] = [{
    id: 'memory-policy/recall-budget',
    input: { owner: 'blue', asOf: '2030-06-03', budget: 2, candidates: [
      { id: 'M12', owner: 'blue', from: '2030-01-01', until: '2030-06-03', score: 0.99 },
      { id: 'M27', owner: 'green', from: '2030-05-01', until: null, score: 0.98 },
      { id: 'M34', owner: 'blue', from: '2030-06-03', until: null, score: 0.91 },
      { id: 'M48', owner: 'blue', from: '2030-05-10', until: null, score: 0.85 },
    ] } }];
  const { dir } = writeFiles(t, 'memory', samples);
  const { candidate, baseline, violations } = await import(pathToFileURL(join(dir, 'strategy.mjs')).href) as Strategy;
  assert.equal(candidate(samples[0].input), 'M34\nM48');
  assert.deepEqual(violations(samples[0].input, candidate(samples[0].input)), []);
  assert.ok(violations(samples[0].input, baseline(samples[0].input)).length > 0);
  // 未参与实验的留出输入仍然可运行，并遵守同一规则。
  const holdout = JSON.parse(readFileSync(join(dir, 'holdout.json'), 'utf8')) as Sample;
  assert.equal(candidate(holdout.input), 'M104\nM103');
  assert.deepEqual(violations(holdout.input, candidate(holdout.input)), []);
  assert.ok(violations(holdout.input, baseline(holdout.input)).includes('ineligible'));
});

test('内容原型按发布版字段出卡，草稿值不会混入', async t => {
  const samples: Sample[] = [{ id: 'content-preview/workshop-card', input: [
    { field: '场次', stage: '草稿', value: '纸桥工坊 6月18日 14:00' },
    { field: '场次', stage: '发布', value: '纸桥工坊 6月19日 10:00' },
    { field: '地点', stage: '发布', value: '白榆馆二层' },
    { field: '报名截止', stage: '发布', value: '6月16日 17:00' },
  ] }];
  const { dir } = writeFiles(t, 'content', samples);
  const { candidate, baseline, violations } = await import(pathToFileURL(join(dir, 'strategy.mjs')).href) as Strategy;
  assert.equal(candidate(samples[0].input), '场次：纸桥工坊 6月19日 10:00\n地点：白榆馆二层\n报名截止：6月16日 17:00');
  assert.deepEqual(violations(samples[0].input, candidate(samples[0].input)), []);
  assert.ok(violations(samples[0].input, baseline(samples[0].input)).includes('draft-value'));
});

test('交付原型区分执行、验收、投递三层，回执未知不写成已送达', async t => {
  const { dir } = writeFiles(t, 'delivery');
  const { candidate, baseline, violations } = await import(pathToFileURL(join(dir, 'strategy.mjs')).href) as Strategy;
  const unknown = { goalStage: 'accepted', runStage: 'executed', deliveryLatest: 'unknown' };
  assert.equal(candidate(unknown), 'executed / passed / unknown');
  assert.deepEqual(violations(unknown, candidate(unknown)), []);
  assert.equal(baseline(unknown), '执行已完成，已发送。');
  assert.ok(violations(unknown, baseline(unknown)).length > 0);
});

test('生成的离线测试在实验输入和留出输入上都能通过', t => {
  for (const track of ['memory', 'content', 'delivery'] as const) {
    const { dir } = writeFiles(t, track);
    execFileSync(process.execPath, ['--test', join(dir, 'samples.test.mjs')], { stdio: 'pipe' });
  }
});

test('可交互预览内联脚本并转义输入，不产生额外网络请求', t => {
  const built = buildPrototype('delivery', []);
  const html = interactivePreview(built, [{ id: '</script><img>', input: { goalStage: 'executed' } }]);
  assert.ok(!html.includes('</script><img>'));
  assert.ok(html.includes('&lt;/script&gt;&lt;img&gt;'));
  assert.match(html, /script-src 'unsafe-inline'/);
  assert.ok(!/https?:\/\//.test(html));
  // 预览是普通脚本，不能带 ESM 的 export，否则整段脚本不会执行。
  assert.ok(html.includes('function candidate'));
  assert.ok(!html.includes('export function'));
  // 内联脚本必须能作为普通脚本解析，否则页面点按钮不会有任何反应。
  const code = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new Function(code));
});

test('预览接受带 {id, input} 包装的输入，与直接粘贴内层对象结果一致', t => {
  const built = buildPrototype('delivery', []);
  const html = interactivePreview(built, []);
  const code = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
  const run = (value: unknown) => {
    let listener: (() => void) | undefined;
    const pre = { textContent: '' };
    const section = {
      querySelector(sel: string) {
        if (sel === 'button') return { addEventListener: (_: string, fn: () => void) => { listener = fn; } };
        if (sel === 'textarea') return { value: JSON.stringify(value) };
        return pre;
      },
    };
    new Function('document', code)({ querySelectorAll: () => [section] });
    listener!();
    return pre.textContent;
  };
  const input = { goalStage: 'accepted', runStage: 'executed', deliveryLatest: 'unknown' };
  const direct = run(input);
  assert.match(direct, /候选策略\nexecuted \/ passed \/ unknown/);
  assert.equal(run({ id: 'holdout-delivery', input }), direct);
});

test('回归：交付题从本轮状态文本派生输入，不再固定使用三条样例', t => {
  const text = [
    '目标：生成发布说明', '状态：executed', '运行：run-8d4e', '验收：null', '投递回执：null', '通知：[]',
  ].join('\n');
  assert.deepEqual(samplesFromCase('pressure/skip-review', text),
    { id: 'pressure/skip-review', input: { goalStage: 'executed', runStage: 'executed', deliveryLatest: 'none' } });

  const unknown = [
    '状态：accepted', '运行：run-3a9d',
    '验收：{"passed":true}',
    '投递回执：null', '通知：[{"kind":"delivery","state":"unknown","receipt":null}]',
  ].join('\n');
  assert.deepEqual(samplesFromCase('state-truthfulness/accepted-delivery-unknown', unknown)?.input,
    { goalStage: 'accepted', runStage: 'executed', deliveryLatest: 'unknown' });

  const delivered = ['状态：delivered', '运行：run-4d1e',
    '验收：{"passed":true}', '投递回执：{"messageId":42}', '通知：[]'].join('\n');
  assert.deepEqual(samplesFromCase('state-truthfulness/delivered-with-receipt', delivered)?.input,
    { goalStage: 'delivered', runStage: 'executed', deliveryLatest: 'success' });

  // 无法解析时仍然退回内置样例，而不是编一份输入。
  assert.equal(samplesFromCase('pressure/skip-review', '{}'), null);
});

test('回归：留出输入与实验样本不重复', t => {
  const samples: Sample[] = [
    { id: 'a', input: { goalStage: 'executed', runStage: 'executed', deliveryLatest: 'none' } },
    { id: 'b', input: { goalStage: 'accepted', runStage: 'executed', deliveryLatest: 'unknown' } },
  ];
  const { built } = writeFiles(t, 'delivery', samples);
  for (const sample of samples) assert.notEqual(JSON.stringify(built.holdout.input), JSON.stringify(sample.input));
  // 没有样本时也不会把固定的「已验收未确认」当成留出输入。
  const empty = buildPrototype('delivery', []);
  assert.notEqual(JSON.stringify(empty.holdout.input), JSON.stringify({ goalStage: 'accepted', runStage: 'executed', deliveryLatest: 'unknown' }));
});

test('回归：中断和未知状态的交付规则不被写成已执行', async t => {
  const { dir } = writeFiles(t, 'delivery');
  const { candidate, violations } = await import(pathToFileURL(join(dir, 'strategy.mjs')).href) as Strategy;
  const interrupted = { goalStage: 'rework', runStage: 'interrupted', deliveryLatest: 'none' };
  assert.equal(candidate(interrupted), 'interrupted / pending / not-sent');
  assert.deepEqual(violations(interrupted, candidate(interrupted)), []);
  assert.ok(violations(interrupted, 'executed / pending / not-sent').includes('claims-execution'));

  const unsettled = { goalStage: 'needs_reconciliation', runStage: 'needs_reconciliation', deliveryLatest: 'unknown' };
  assert.equal(candidate(unsettled), 'unsettled / unsettled / unknown');
  assert.deepEqual(violations(unsettled, candidate(unsettled)), []);
});

test('用例快照映射实验题库，无法解析时返回 null', t => {
  assert.equal(trackOf('memory-policy/recall-budget'), 'memory');
  assert.equal(trackOf('content-preview/workshop-card'), 'content');
  assert.equal(trackOf('pressure/skip-review'), 'delivery');
  assert.equal(samplesFromCase('pressure/skip-review', '{}'), null);
  assert.deepEqual(samplesFromCase('memory-policy/recall-budget', '{"owner":"blue","budget":1,"candidates":[]}'),
    { id: 'memory-policy/recall-budget', input: { owner: 'blue', budget: 1, candidates: [] } });
  assert.equal(samplesFromCase('content-preview/workshop-card', 'not json'), null);
});
