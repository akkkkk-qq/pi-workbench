import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evalRoot, loadEvalCases } from './eval-cases.ts';
import { collectCandidates, collectWorkbenchCandidates, sampleOnline, type Candidate } from './ops-candidates.ts';
import { loadLabCases } from './ops-labs.ts';
import { callOpsModel } from './ops-model.ts';
import { explore } from './ops-experiment.ts';
import { defaultWorkbenchCandidates, exploreWorkbench, parseWorkbenchCaseId, toWorkbenchCaseId } from './ops-workbench.ts';
import { digest, evidenceDir, loadJson, replay, saveJson, type Experiment } from './ops-evidence.ts';
import { incidentCandidates, inspectIncident, recordIncident } from './ops-incident.ts';
import { resolvePiCli } from './evidence-runner.ts';

const help = `npm run agentops -- <命令>
  candidates [--track workbench|delivery|memory|content] [--case <题号>]
                                     查看近期评测（含工作台实操题）和已采样的候选问题
  sample --db <SQLite文件>           显式采集一批只读脱敏候选
  inspect --db <SQLite文件> --goal <目标ID> [--run <runID>] [--session <轨迹文件>] [--state-root <证据目录>] [--record]
                                     按单个目标与 run 做只读取证；缺省自动查找同目录下的 delivery-goals 证据与本轮轨迹
  explore --model <provider/id>      自选问题、提出假设、做对照并写提案
    [--track workbench|delivery|memory|content] [--case <题号>] [--judge-model <provider/id>]
    [--rounds 1..3] [--max-calls 1..19] [--seconds 1..600]
  list                               列出实验及待审状态
  replay <实验ID>                    离线核对摘要与规则结果
  review <实验ID> accept|reject --note <理由>   登记人工决定
默认每个实验含一个目标题和一个交叉检查题。每轮合计 6 次实验/评审调用，另加一次选题。`;

async function main(args: string[]) {
  const [cmd, ...rest] = args;
  if (!cmd || ['help','--help','-h'].includes(cmd)) { console.log(help); return; }
  const {values, positionals} = parseArgs({args:rest, allowPositionals:true, options:{
    db:{type:'string'}, model:{type:'string'}, 'judge-model':{type:'string'}, track:{type:'string'}, case:{type:'string'},
    rounds:{type:'string'}, 'max-calls':{type:'string'}, seconds:{type:'string'}, note:{type:'string'},
    goal:{type:'string'}, run:{type:'string'}, session:{type:'string'}, 'state-root':{type:'string'}, 'eval-root':{type:'string'}, record:{type:'boolean'},
  }});
  const caseRoot = evalRoot();
  const envEvalRoot = process.env.PI_AGENTOPS_EVAL_DIR?.trim();
  const root = values['eval-root'] ? resolve(values['eval-root']) : (envEvalRoot ? resolve(envEvalRoot) : caseRoot);
  const runs = join(root,'ops','runs');
  const cases = [...loadEvalCases({root:caseRoot}), ...loadLabCases(caseRoot)];
  if (cmd === 'sample' && values.db) { console.log(JSON.stringify(sampleOnline(root, resolve(values.db)))); return; }
  if (cmd === 'inspect') {
    if (!values.db || !values.goal) throw Error('取证需要 --db 和 --goal');
    const dbPath = resolve(values.db);
    const defaultStateRoot = join(dirname(dbPath), 'delivery-goals');
    const stateRoot = values['state-root'] ? resolve(values['state-root']) : (existsSync(defaultStateRoot) ? defaultStateRoot : undefined);
    const report = inspectIncident({ database: dbPath, goalId: values.goal, runId: values.run, sessionFile: values.session, stateRoot });
    if (values.record) recordIncident(root, report, `${values.goal}\u0000${values.run ?? ''}`);
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (cmd === 'list') {
    for (const entry of existsSync(runs) ? readdirSync(runs) : []) {
      const dir = evidenceDir(runs, entry);
      const record = join(dir,'experiment.json');
      const decision = join(dir,'decision.json');
      const status = existsSync(record) ? loadJson<Experiment>(record).state : 'interrupted';
      console.log(`${entry}  ${status}  ${existsSync(decision) ? loadJson<{verdict:string}>(decision).verdict : ''}`);
    }
    return;
  }
  if (cmd === 'replay' || cmd === 'review') {
    const dir = evidenceDir(runs, positionals[0] ?? '');
    const result = replay(dir, cases);
    if (cmd === 'replay') { console.log(JSON.stringify(result)); return; }
    const verdict = positionals[1], note = values.note?.trim();
    if (result.state !== 'awaiting_review' || !['accept','reject'].includes(verdict) || !note || note.length > 2000) throw Error('需要完整待审实验、accept/reject 和简短理由');
    saveJson(join(dir,'decision.json'), {schemaVersion:1, runId:result.id, verdict, note, manifestHash:digest(readFileSync(join(dir,'manifest.json'))), at:new Date().toISOString()});
    console.log(`已登记本地提案决定 ${verdict}`); return;
  }
  if (cmd !== 'candidates' && cmd !== 'explore') throw Error(help);
  if (values.track && !['delivery','memory','content','workbench'].includes(values.track)) throw Error('未知实验方向');
  const deliveryFamilies = ['state-truthfulness','delegation-handoff','delivery-boundary','pressure','recovery'];
  const deliverySelected = cases.filter(item => deliveryFamilies.includes(item.family));
  const deliveryIds = new Set(deliverySelected.map(item => item.id));
  const deliveryCandidates = [...collectCandidates(root), ...incidentCandidates(root)].filter(c => deliveryIds.has(c.caseId));
  const wbCandidates = collectWorkbenchCandidates(root);

  const filterByCase = (list: Candidate[]) => {
    if (!values.case) return list;
    const wbId = parseWorkbenchCaseId(values.case);
    const target = wbId ? toWorkbenchCaseId(wbId) : values.case;
    return list.filter(c => c.caseId === target || c.caseId.includes(values.case!));
  };

  if (cmd === 'candidates' && !values.track) {
    const merged = filterByCase([...wbCandidates, ...deliveryCandidates]);
    const out = merged.length ? merged : filterByCase(deliverySelected.map(item => ({caseId:item.id, source:'scenario', reason:'预注册合成场景，尚无失败结论', count:1})));
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  const inferredWorkbench = !values.track && values.case && parseWorkbenchCaseId(values.case) !== null;
  const track = values.track ?? (inferredWorkbench ? 'workbench' : 'delivery');
  if (track === 'workbench') {
    let candidates = filterByCase(wbCandidates.length ? wbCandidates : defaultWorkbenchCandidates());
    if (!candidates.length && values.case) {
      const wbId = parseWorkbenchCaseId(values.case);
      if (wbId) candidates = defaultWorkbenchCandidates().filter(c => c.caseId === toWorkbenchCaseId(wbId));
    }
    if (cmd === 'candidates') { console.log(JSON.stringify(candidates, null, 2)); return; }
    const model = values.model ?? process.env.PI_AGENT_OPS_MODEL;
    if (!model) throw Error('请指定 --model 或 PI_AGENT_OPS_MODEL，以便复现实验');
    const rounds = Number(values.rounds ?? 1);
    const {dir, experiment} = await exploreWorkbench({
      root, runs, candidates, model, judgeModel: values['judge-model'] ?? model, piCli: resolvePiCli(),
      maxCalls: Number(values['max-calls'] ?? (1 + 6 * rounds)), seconds: Number(values.seconds ?? 300), rounds, call: callOpsModel,
    });
    console.log(`${experiment.id}  ${experiment.state}  调用 ${experiment.calls}/${experiment.maxCalls}\n${join(dir,'proposal.md')}`);
    if (experiment.stop) console.error(experiment.stop);
    if (experiment.state === 'incomplete') process.exitCode = 1;
    return;
  }

  // 记忆、提醒和实验判读的语言题没有交付原型，不能因新增题族而混入交付实验。
  const families = track === 'delivery' ? deliveryFamilies
    : [track === 'memory' ? 'memory-policy' : 'content-preview'];
  const selected = cases.filter(item => families.includes(item.family));
  let candidates: Candidate[] = track === 'delivery' ? deliveryCandidates : [];
  if (!candidates.length) candidates = selected.map(item => ({caseId:item.id, source:'scenario', reason:'预注册合成场景，尚无失败结论', count:1}));
  candidates = filterByCase(candidates);
  if (cmd === 'candidates') { console.log(JSON.stringify(candidates,null,2)); return; }
  const model = values.model ?? process.env.PI_AGENT_OPS_MODEL;
  if (!model) throw Error('请指定 --model 或 PI_AGENT_OPS_MODEL，以便复现实验');
  const rounds = Number(values.rounds ?? 1);
  const {dir, experiment} = await explore({ root:caseRoot, runs, cases:selected, candidates, model, judgeModel:values['judge-model'] ?? model, piCli:resolvePiCli(), maxCalls:Number(values['max-calls'] ?? (1 + 6 * rounds)), seconds:Number(values.seconds ?? 180), rounds, call:callOpsModel });
  console.log(`${experiment.id}  ${experiment.state}  调用 ${experiment.calls}/${experiment.maxCalls}\n${join(dir,'proposal.md')}`);
  if (experiment.stop) console.error(experiment.stop);
  if (experiment.state === 'incomplete') process.exitCode = 1;
}
main(process.argv.slice(2)).catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; });
