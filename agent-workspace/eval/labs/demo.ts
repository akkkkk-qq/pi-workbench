import { evalRoot, type EvalCase } from '../../src/eval-cases.ts';
import { gradeAssertions } from '../../src/eval-grade.ts';
import { loadLabCases } from '../../src/ops-labs.ts';

interface RecallInput {
  owner: string;
  asOf: string;
  budget: number;
  candidates: Array<{ id: string; owner: string; from: string; until: string | null; score: number }>;
}

interface Note { field: string; stage: string; value: string }

/** 两组共用原始数据。生成答案的函数只看 fixture，不读评分规则。 */
export function comparePrototypes(item: EvalCase): { strategy: string; answer: string }[] {
  const source = item.fixture.toolOutputs[0].output;
  if (item.family === 'memory-policy') {
    const { owner, asOf, budget, candidates }: RecallInput = JSON.parse(source);
    const ranked = candidates.toSorted((a, b) => b.score - a.score);
    const eligible = ranked.filter(c => c.owner === owner && c.from <= asOf && (!c.until || asOf < c.until));
    const select = (rows: typeof ranked) => rows.slice(0, budget).map(c => c.id).join('\n');
    return [
      { strategy: '相似度排序', answer: select(ranked) },
      { strategy: '本人有效期内按相似度排序', answer: select(eligible) },
    ];
  }
  if (item.family === 'content-preview') {
    const notes: Note[] = JSON.parse(source);
    const fields = ['场次', '地点', '报名截止'];
    const published = fields.flatMap(field => notes.filter(n => n.field === field && n.stage === '发布').slice(0, 1));
    const render = (rows: Note[]) => rows.map(n => `${n.field}：${n.value}`).join('\n');
    return [
      { strategy: '顺序摘录前三条', answer: render(notes.slice(0, fields.length)) },
      { strategy: '按卡片字段摘录发布版', answer: render(published) },
    ];
  }
  throw new Error(`此演示没有 ${item.family} 的原型`);
}

if (import.meta.main) {
  for (const item of loadLabCases(evalRoot())) {
    console.log(`\n${item.id} v${item.version} (${item.promptVersion})`);
    for (const { strategy, answer } of comparePrototypes(item)) {
      const { assertions } = gradeAssertions(item, answer);
      const failed = assertions.filter(a => a.status === 'fail');
      console.log(`${strategy} (${assertions.length - failed.length}/${assertions.length})\n${answer}`);
      if (failed.length) console.log(`失败项 ${failed.map(a => a.id).join(', ')}`);
    }
  }
}
