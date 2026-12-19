import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const helpers=dirname(fileURLToPath(import.meta.url)),repo=fs.realpathSync(resolve(helpers,'../../../..'));
const workspace=join(repo,'agent-workspace'),temp=fs.realpathSync(tmpdir());
const sourcePaths=['src/pi-supervisor.mjs','src/pi-crash-recovery.mjs','src/pi-control-files.mjs','src/process-identity.ts','tests/pi-supervisor.test.ts','tests/pi-crash-recovery.test.ts','tests/helpers/isolated-environment.mjs','tests/helpers/fake-pi-instance.mjs'];
const patterns={identity:'领取使用出生身份|foreign instance|pid mismatch|session file cannot be found|another process shutdown',control:'valid restart|relaunches /new|exit_unconfirmed|relaunch_failed|pre-existing request|never commits|child exits with no operation|stuck after an explicit shutdown',recovery:'恢复预算|Windows 异常守护|启用异常守护|父监督器死于|主动停止优先|SIGINT 持久|自动恢复尚未',publication:'状态 JSON 发布受阻|状态发布受阻|Windows 临时发布故障|状态发布诊断输出失败'};
const tsx=join(workspace,'node_modules/tsx/dist/cli.mjs');
const hashes=()=>Object.fromEntries(sourcePaths.map(path=>[path,createHash('sha256').update(fs.readFileSync(join(workspace,path))).digest('hex')]));
const json=(path,value)=>fs.writeFileSync(path,JSON.stringify(value,null,2)+'\n');
function fail(message,next='检查命令参数，先运行 doctor。'){throw Object.assign(Error(message),{next});}
function parse() {
  const [command,...rest]=process.argv.slice(2),options={command,dryRun:false};
  for(let i=0;i<rest.length;i++) {
    if(rest[i]==='--dry-run')options.dryRun=true;
    else if(['--feature','--fault','--run'].includes(rest[i])) {const key=rest[i].slice(2),value=rest[++i];if(!value||value.startsWith('--')||options[key])fail('参数缺失或重复');options[key]=value;}
    else fail('未知参数 '+rest[i]);
  }
  if(!['doctor','run','cleanup'].includes(command))fail('命令必须是 doctor、run 或 cleanup');
  if(options.fault&&options.fault!=='legacy-report')fail('只允许 legacy-report 故障注入');
  if(command==='run') {options.feature??='all';if(options.feature!=='all'&&!patterns[options.feature])fail('未知 feature');if(options.run)fail('run 不能复用已有目录');if(options.fault&&options.feature!=='publication')fail('故障注入仅适用于 publication');}
  else if(options.feature||options.fault)fail('该命令不接受 feature/fault');
  if(command==='cleanup'&&!options.run)fail('cleanup 必须指定绝对 --run');
  return options;
}
function preflight() {
  if(process.platform!=='win32')fail('该验证要求真实 Windows 环境');
  const [major,minor]=process.versions.node.split('.').map(Number);if(major<22||(major===22&&minor<19))fail('需要 Node >=22.19');
  for(const path of [...sourcePaths.map(p=>join(workspace,p)),tsx])if(!fs.statSync(path).isFile())fail('缺少文件 '+path,'恢复本地依赖或正确检出，禁止启动真实 Pi 代替夹具。');
  return {platform:process.platform,node:process.version,repo,tsx,sourceHashes:hashes(),assurance:'Windows synthetic fixtures; no main Pi/model/Telegram or delivery E2E'};
}
function noLinks(path) {
  if(fs.lstatSync(path).isSymbolicLink())fail('拒绝符号链接 '+path,'保留现场，使用原始直接临时目录。');
  if(fs.statSync(path).isDirectory())for(const entry of fs.readdirSync(path))noLinks(join(path,entry));
}
function owned(run) {
  if(!isAbsolute(run))fail('--run 必须是绝对路径');
  const full=resolve(run),match=/^work-pi-supervisor-verify-([0-9a-f-]{36})$/.exec(basename(full));
  if(!match||dirname(full).toLowerCase()!==temp.toLowerCase())fail('拒绝非本工具直接 TEMP 子目录','使用 run 输出的完整目录，不能指定工作区或其他路径。');
  noLinks(full);
  if(fs.realpathSync(full).toLowerCase()!==full.toLowerCase())fail('临时根解析路径不一致');
  const owner=JSON.parse(fs.readFileSync(join(full,'owner.json'))),manifest=JSON.parse(fs.readFileSync(join(full,'manifest.json')));
  for(const value of [owner,manifest])if(value.uuid!==match[1]||value.repo!==repo||value.run!==full||value.temp!==temp||value.tool!=='verify-pi-supervisor')fail('目录所有权不匹配','保留目录并检查 owner.json / manifest.json，禁止手动绕过检查。');
  return {full,manifest};
}
async function processCheck(manifest) {
  if(!manifest.completed||manifest.timedOut||manifest.spawnError||manifest.evidenceError||manifest.signal||![0,1].includes(manifest.code))fail('运行未正常完成，拒绝自动清理','检查 evidence 日志和已记录的精确 PID，人工核对遗留夹具后保留证据。');
  const identities=fixtureIdentities(join(manifest.run,'evidence/fixtures'));
  identities.set(manifest.runnerPid,{pid:manifest.runnerPid,registeredAtMs:Date.parse(manifest.startedAt)});
  for(const pid of manifest.fixturePids??[])if(!identities.has(pid))identities.set(pid,{pid});
  const pids=[...identities.keys()].filter(Number.isInteger);
  const {systemProcessSnapshot}=await import(pathToFileURL(join(workspace,'src/process-identity.ts')));
  const snapshot=await systemProcessSnapshot(pids),observations=pids.map(pid=>{
    const claimed=identities.get(pid),seen=snapshot.processProbe.inspect(pid);
    // OS 出生晚于夹具已经登记的时间，足以证明 PID 被复用；不碰新占用者。
    const reused=seen.exists&&(claimed.creationTime&&Number.isFinite(Date.parse(claimed.creationTime))&&Number.isFinite(Date.parse(seen.creationTime))?claimed.creationTime!==seen.creationTime:Number.isFinite(claimed.registeredAtMs)&&Date.parse(seen.creationTime)>claimed.registeredAtMs+1000);
    return {...claimed,currentCreationTime:seen.creationTime,state:!seen.exists?'gone':reused?'pid_reused':'alive_or_unverifiable',descendants:!seen.exists?snapshot.descendantProbe.list(pid):[]};
  }),live=observations.filter(row=>row.state==='alive_or_unverifiable'||row.descendants.length).map(row=>row.pid);
  if(live.length)fail('记录进程仍存活、身份未知或留有直接子进程，拒绝清理 '+live.join(','),'核对这些精确 PID 的出生身份与夹具入口；本工具不会终止未知进程。');
  return {knownPids:pids,live:[],observations};
}
function fixtureIdentities(fixtures) {
  const identities=new Map();
  if(!fs.existsSync(fixtures))return identities;
  const add=(pid,fields)=>{if(Number.isInteger(pid)&&pid>0)identities.set(pid,{...identities.get(pid),pid,...fields});};
  for(const name of fs.readdirSync(fixtures))if(name.startsWith('pi-supervisor-test-')) {
    const root=join(fixtures,name);
    for(const folder of ['instances','supervisors'])if(fs.existsSync(join(root,folder)))for(const file of fs.readdirSync(join(root,folder)))if(file.endsWith('.json')) {
      const row=JSON.parse(fs.readFileSync(join(root,folder,file)));
      add(folder==='instances'?row.pid:row.supervisorPid,{registeredAtMs:row.startedAtMs});
    }
    const status=join(root,'crash-recovery-status.json');if(fs.existsSync(status)) {
      const row=JSON.parse(fs.readFileSync(status));for(const identity of [row.supervisor,row.child])if(identity?.creationTime)add(identity.pid,{creationTime:identity.creationTime});
    }
  }
  return identities;
}
function collect(scratch,evidence) {
  const pids=[];fs.mkdirSync(join(evidence,'fixtures'),{recursive:true});
  for(const entry of fs.readdirSync(scratch))if(entry.startsWith('pi-supervisor-test-')) {
    const root=join(scratch,entry);noLinks(root);fs.cpSync(root,join(evidence,'fixtures',entry),{recursive:true});
    const instances=join(root,'instances');if(fs.existsSync(instances))for(const name of fs.readdirSync(instances))if(name.endsWith('.json')) {const row=JSON.parse(fs.readFileSync(join(instances,name)));if(Number.isInteger(row.pid))pids.push(row.pid);}
  }
  return [...new Set(pids)];
}
async function run(options,identity) {
  const args=[tsx,'--import',pathToFileURL(join(workspace,'tests/helpers/isolated-environment.mjs')).href,'--import',pathToFileURL(join(helpers,'capture-fixtures.mjs')).href];
  if(options.fault)args.push('--import',pathToFileURL(join(helpers,'legacy-report.mjs')).href);
  args.push('--test','--test-reporter=tap','--test-concurrency=1');
  if(options.feature!=='all')args.push('--test-name-pattern',patterns[options.feature]);
  args.push(...['tests/pi-supervisor.test.ts','tests/pi-crash-recovery.test.ts'].map(p=>join(workspace,p)));
  if(options.dryRun) {console.log(JSON.stringify({dryRun:true,command:[process.execPath,...args],plan:'创建独立 TEMP/scratch；执行隔离夹具及其自身 teardown；保留证据；240 秒超时仅停止本次 runner，不自动清理未知状态。',writes:false,spawn:false,delete:false},null,2));return;}
  const uuid=randomUUID(),root=join(temp,'work-pi-supervisor-verify-'+uuid),scratch=join(root,'scratch'),evidence=join(root,'evidence');
  fs.mkdirSync(scratch,{recursive:true});fs.mkdirSync(evidence);
  const binding={tool:'verify-pi-supervisor',uuid,repo,run:root,temp};json(join(root,'owner.json'),binding);
  const manifest={...binding,feature:options.feature,fault:options.fault??null,startedAt:new Date().toISOString(),completed:false};json(join(root,'manifest.json'),manifest);
  json(join(evidence,'identity.json'),identity);json(join(evidence,'command.json'),{executable:process.execPath,args,cwd:workspace});
  const env={...process.env};for(const key of Object.keys(env))if(/^(PI_AGENT_|QQ_MAIL_|WORK_PI_REAL_TEST)/i.test(key)||['NODE_OPTIONS','PI_CODING_AGENT_DIR'].includes(key.toUpperCase()))delete env[key];
  Object.assign(env,{TEMP:scratch,TMP:scratch,PI_SUPERVISOR_TEST_DEBUG:'1',WORK_PI_VERIFY_SCRATCH:scratch,WORK_PI_VERIFY_EVIDENCE:evidence});
  console.log('run '+root);
  const stdout=fs.createWriteStream(join(evidence,'stdout.tap')),stderr=fs.createWriteStream(join(evidence,'stderr.log'));let output='';
  const child=spawn(process.execPath,args,{cwd:workspace,env,stdio:['ignore','pipe','pipe'],windowsHide:true});manifest.runnerPid=child.pid;json(join(root,'manifest.json'),manifest);
  child.stdout.on('data',chunk=>{stdout.write(chunk);output+=chunk;});child.stderr.on('data',chunk=>stderr.write(chunk));
  const timer=setTimeout(()=>{manifest.timedOut=true;child.kill();},240000);
  const exit=await new Promise(resolve=>{child.once('error',error=>{manifest.spawnError=String(error);});child.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);
  await Promise.all([new Promise(r=>stdout.end(r)),new Promise(r=>stderr.end(r))]);
  try {manifest.fixturePids=collect(scratch,evidence);}catch(error){manifest.evidenceError=String(error);}
  manifest.completed=true;manifest.finishedAt=new Date().toISOString();Object.assign(manifest,exit);json(join(root,'manifest.json'),manifest);
  const count=name=>{const matches=[...output.matchAll(new RegExp('^# '+name+' (\\d+)\\s*$','gm'))];return matches.length?Number(matches.at(-1)[1]):null;};
  const counts=Object.fromEntries(['tests','pass','fail','cancelled','skipped'].map(name=>[name,count(name)]));
  const namePattern=options.feature==='all'?null:new RegExp(patterns[options.feature]);
  const matchedTestCount=[...output.matchAll(/^# Subtest: (.+)$/gm)].filter(([,name])=>namePattern?namePattern.test(name):!name.includes('\\')&&!name.endsWith('.ts')).length;
  let passed=exit.code===0&&!manifest.timedOut&&!manifest.spawnError&&matchedTestCount>0&&counts.pass>0&&counts.fail===0&&counts.cancelled===0;
  let processes;try{processes=await processCheck(manifest);}catch(error){processes={refused:error.message,nextAction:error.next};}
  passed=passed&&!processes.refused;
  const summary={feature:options.feature,fault:options.fault??null,status:passed?'passed':'failed',exit,counts,matchedTestCount,evidenceError:manifest.evidenceError??null,sourceHashes:identity.sourceHashes,processes,evidence,assurance:identity.assurance,nextAction:passed?'查看合成夹具证据后运行 cleanup --run '+root:processes.nextAction??'检查 stdout.tap 的首个失败断言与 stderr.log；修复后以相同命令重跑。故障注入失败不能计作产品通过。'};
  json(join(evidence,'summary.json'),summary);console.log(JSON.stringify(summary,null,2));process.exitCode=manifest.evidenceError?2:passed?0:1;
}
try {
  const options=parse(),identity=preflight();
  if(options.command==='run')await run(options,identity);
  else if(options.command==='doctor') {const result={...identity};if(options.run){const ownedRun=owned(options.run);result.manifest=ownedRun.manifest;result.summary=fs.existsSync(join(ownedRun.full,'evidence/summary.json'))?JSON.parse(fs.readFileSync(join(ownedRun.full,'evidence/summary.json'))):null;}console.log(JSON.stringify(result,null,2));}
  else {const {full,manifest}=owned(options.run);if(options.dryRun)console.log(JSON.stringify({dryRun:true,run:full,plan:'正式清理会异步查询已记录的精确 PID；不确定或活动进程拒绝。仅删除 scratch，保留 owner、manifest、evidence。',writes:false,spawn:false,delete:false},null,2));else {const processes=await processCheck(manifest);const scratch=join(full,'scratch');if(fs.existsSync(scratch))fs.rmSync(scratch,{recursive:true});console.log(JSON.stringify({cleaned:scratch,evidence:join(full,'evidence'),processes},null,2));}}
}catch(error){console.error(JSON.stringify({error:error.message,nextAction:error.next??'检查检出和依赖，保留现场；运行 doctor 后重试。'},null,2));process.exitCode=2;}
