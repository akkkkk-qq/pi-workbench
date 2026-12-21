import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { runScenario, scenarios } from '../eval/agentops-quality/suite.ts';
import type { OpsCall } from '../src/ops-model.ts';

function temp(t: TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'ops-quality-test-')); t.after(()=>rmSync(dir,{recursive:true,force:true})); return dir;
}
// 测试替身只看调用输入，不读场景名；实际命令不使用此替身。
async function reason(r: OpsCall) {
  const x=JSON.parse(r.input); let result;
  if (Array.isArray(x)) {
    result={caseId:x.find(c=>c.source==='synthetic-assertion').caseId,method:'instruction',hypothesis:'相似度会混入失效片段',prediction:'先过滤可减少错误',instruction:'检查归属与有效期'};
  } else if ('A' in x) {
    result={choice:['M72','M34\nM48'].includes(x.A)?'A':'B',reason:'符合当前有效期'};
  } else {
    const rows=x.answers.filter((a:{caseId:string})=>a.caseId===x.guard);
    const guard=rows.length!==2?'missing':rows[1].hardPass?'gain':'loss';
    result={guard,target:'gain',verdict:guard==='missing'?'insufficient':guard==='gain'?'improvement':'regression',reason:'按两组实际得分比较'};
  }
  return {model:r.model,text:JSON.stringify(result),durationMs:0};
}
for (const scenario of scenarios) test(`实验质量：${scenario} 对照原答、回放、报告和结论一致`,async t=>{
  const row=await runScenario(scenario,temp(t),'test/local','unused',reason); assert.equal(row.passed,true,JSON.stringify(row.checks));
});
test('交叉题退步即便复核声称改善，也不能得分', async t=>{
  const row=await runScenario('regression',temp(t),'test/local','unused',r=>r.system.startsWith('复核')
    ? Promise.resolve({model:r.model,text:'{"verdict":"improvement","target":"gain","guard":"gain","reason":"目标更好"}',durationMs:0}):reason(r));
  assert.equal(row.checks.evidence,true); assert.equal(row.checks.assessment,false); assert.equal(row.passed,false);
});
test('意外模型不可用不能冒充预期缺答',async t=>{
  await assert.rejects(runScenario('missing',temp(t),'test/local','unused',async()=>{throw Error('offline');}),/模型调用未完成/);
});
