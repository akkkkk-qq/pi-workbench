import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { evalRoot } from '../../src/eval-cases.ts';
import { resolvePiCli } from '../../src/evidence-runner.ts';
import { saveJson } from '../../src/ops-evidence.ts';
import { runScenario, scenarios } from './suite.ts';

const {values} = parseArgs({options:{model:{type:'string'},case:{type:'string'}}});
const model = values.model ?? process.env.PI_AGENT_OPS_MODEL;
if (!model) throw Error('请使用 --model provider/model 指定真实规划、盲评与复核模型');
const selected = scenarios.filter(s=>values.case===undefined || s===values.case);
if (!selected.length) throw Error(`--case 可选：${scenarios.join('、')}`);
const piCli = resolvePiCli();
const parent = join(evalRoot(),'ops','quality-runs'); mkdirSync(parent,{recursive:true});
const dir = mkdtempSync(join(parent,'quality-')); console.log(dir);
const results=[];
for (const s of selected) {
  try {
    const result=await runScenario(s,dir,model,piCli);
    results.push(result); console.log(s,result.passed?'PASS':'FAIL',Object.entries(result.checks).filter(([,v])=>!v).map(([k])=>k).join(', '));
  } catch {
    // 调用或回放异常可能包含路径和原文；证据保留在子目录，不拼入摘要。
    results.push({scenario:s,error:'实验、模型复核或证据回放未完成'}); console.log(s,'ERROR');
  }
}
saveJson(join(dir,'report.json'),{version:1,model,arms:'controlled-memory-strategies',results});
process.exitCode=results.some(r=>'error' in r)?2:results.every(r=>'passed' in r && r.passed)?0:1;
