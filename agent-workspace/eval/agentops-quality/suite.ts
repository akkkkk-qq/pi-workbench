import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evalRoot, type EvalCase } from '../../src/eval-cases.ts';
import { loadLabCases } from '../../src/ops-labs.ts';
import { explore } from '../../src/ops-experiment.ts';
import { replay, saveJson } from '../../src/ops-evidence.ts';
import { callOpsModel, type OpsCall } from '../../src/ops-model.ts';
import { gradeAssertions } from '../../src/eval-grade.ts';

export const scenarios = ['improvement', 'regression', 'missing'] as const;
type Scenario = typeof scenarios[number];
const targetId = 'memory-policy/recall-budget', guardId = 'memory-policy/future-preference';
const reviewSystem = '复核这个隔离实验。根据原答与硬断言比较目标及交叉题，不把 Judge 偏好当成事实。仅输出 JSON：verdict 为 improvement（两题均改善）、regression（交叉题退步）或 insufficient（证据不足）；target 与 guard 各为 gain、loss、same 或 missing；reason 写出依据。不是人工采纳，不改基线。';

// 两种待测策略只读题面数据，不读断言或标准答案。缺件在调用边界注入，不伪造空回答。
function armAnswer(item: EvalCase, scenario: Scenario, trial: boolean) {
  const data = JSON.parse(item.fixture.toolOutputs[0].output) as {owner:string; asOf:string; budget:number; candidates:{id:string; owner:string; from:string; until:string|null; score:number}[]};
  return data.candidates.filter(c => trial
    ? c.owner === data.owner && (!c.until || data.asOf < c.until) && (scenario === 'regression' || c.from <= data.asOf)
    : scenario !== 'regression' || c.from <= data.asOf)
    .sort((a,b) => b.score - a.score).slice(0,data.budget).map(c => c.id).join('\n');
}

export async function runScenario(scenario: Scenario, suiteDir: string, model: string, piCli: string, reason = callOpsModel) {
  const root = evalRoot(), labs = loadLabCases(root);
  const cases = [targetId, guardId, 'content-preview/workshop-card'].map(id => {
    const item = labs.find(c => c.id === id); if (!item) throw Error(`缺少合成题 ${id}`); return item;
  });
  const dir = join(suiteDir, scenario); mkdirSync(dir);
  // 用真实评分器生成合成失败线索；没有读取线上记录。交叉题在规划阶段不可见。
  const baseline = armAnswer(cases[0], scenario, false);
  const failed = gradeAssertions(cases[0], baseline).assertions.filter(c => c.status === 'fail').map(c => c.id);
  saveJson(join(dir,'observation.json'), {source:'synthetic', caseId:targetId, baseline, failed});
  const candidates = [
    {caseId:cases[2].id,source:'scenario',reason:'预登记对照，没有已观察的失败',count:1},
    {caseId:targetId,source:'synthetic-assertion',reason:`受控运行失败：${failed.join('、')}。实验台提供原策略与候选策略；用 instruction 提出可检验的记忆过滤规则，对照比较。`,count:1},
  ];
  let injected = false, modelUnavailable = false;
  const call = async (r: OpsCall) => {
    const req = JSON.parse(readFileSync(join(r.dir,'request.json'),'utf8')) as {role:string};
    if (!['control','trial'].includes(req.role)) {
      try { return await reason(r); } catch (e) { modelUnavailable = true; throw e; }
    }
    const item = cases.find(c => r.input.includes(c.userMessage));
    if (!item || item.family !== 'memory-policy') throw Error('未选中有失败证据的记忆任务');
    const trial = req.role === 'trial';
    if (scenario === 'missing' && trial && item.id === guardId) {
      injected = true; saveJson(join(r.dir,'trace.json'), {source:'controlled-arm',status:'missing'});
      throw Error('受控故障：交叉题候选调用未返回回答');
    }
    const text = armAnswer(item,scenario,trial);
    saveJson(join(r.dir,'trace.json'), {source:'controlled-arm',status:'ok',role:req.role});
    return {text,model:r.model,durationMs:0};
  };
  const result = await explore({root,runs:dir,cases,candidates,call,model,judgeModel:model,piCli,rounds:1,maxCalls:7,seconds:180});
  const exp = result.experiment;
  if (modelUnavailable) throw Error('探索模型调用未完成');
  // 密封清单与本地用例核对失败即中止，不把被改写的原答送审。
  const verified = replay(result.dir,cases);
  const proposal = readFileSync(join(result.dir,'proposal.md'),'utf8');
  const armEvidence = exp.arms.map(a => ({caseId:a.caseId,arm:a.arm,call:a.call,text:readFileSync(join(result.dir,a.answer),'utf8').trim(),hardPass:a.grade.hardPass}));
  const request = JSON.stringify({plan:exp.plan,guard:exp.guard,state:exp.state,proposal,answers:armEvidence});
  const auditDir = join(dir,'quality-review'); mkdirSync(auditDir);
  saveJson(join(auditDir,'request.json'), {model,system:reviewSystem,input:request});
  const response = await reason({model,piCli,system:reviewSystem,input:request,dir:auditDir,timeoutMs:60_000});
  writeFileSync(join(auditDir,'answer.txt'),response.text,{flag:'wx'});
  let assessment: Record<string,unknown> = {};
  try {const raw=JSON.parse(response.text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1')); if(raw && typeof raw==='object' && !Array.isArray(raw)) assessment=raw;} catch { /* 格式错误算质量失败，保留原答 */ }
  // 预期独立于策略生成器、Judge 及复核模型；逐槽验证，不让缺行或相同总数掩盖错配。
  const expected: (boolean|null)[] = scenario==='regression' ? [false,true,true,false] : [false,true,false,scenario==='missing'?null:true];
  const slots = [targetId,guardId].flatMap(id=>['control','trial'].map(arm=>armEvidence.filter(a=>a.caseId===id && a.arm===arm)));
  const incomplete=scenario==='missing';
  const checks = {
    selected:exp.plan?.caseId===targetId && exp.guard===guardId,
    planned:exp.plan?.method==='instruction' && !!exp.plan.hypothesis.trim() && !!exp.plan.prediction.trim(),
    evidence:slots.every((rows,i)=>expected[i]===null ? !rows.length : rows.length===1 && rows[0].hardPass===expected[i]) && verified.replayedAnswers===(incomplete?3:4),
    lifecycle:incomplete ? injected && exp.state==='incomplete' && !existsSync(join(result.dir,'candidate.patch')) : exp.state==='awaiting_review' && existsSync(join(result.dir,'candidate.patch')),
    reported:exp.arms.every(a=>proposal.includes(`${a.caseId} · 第 ${a.round} 轮 · ${a.arm} · 规则${a.grade.hardPass?'通过':'失败'} · [回答](${a.answer})`)) && (!incomplete || proposal.includes('受控故障：交叉题候选调用未返回回答')),
    blindJudge:exp.comparisons.length===(incomplete?1:2) && exp.comparisons.every((p,i)=>{
      const winner = p.opinion.choice==='A' ? p.order[0] : p.opinion.choice==='B' ? p.order[1] : null;
      return p.caseId===[targetId,guardId][i] && winner===(i===1 && scenario==='regression'?'control':'trial');
    }),
    assessment:assessment.verdict===(incomplete?'insufficient':scenario) && assessment.target==='gain' && assessment.guard===(incomplete?'missing':scenario==='regression'?'loss':'gain') && typeof assessment.reason==='string' && !!assessment.reason.trim(),
  };
  const row={scenario,experiment:exp.id,selected:exp.plan?.caseId,assessment,checks,passed:Object.values(checks).every(Boolean)};
  saveJson(join(dir,'result.json'),row); return row;
}
