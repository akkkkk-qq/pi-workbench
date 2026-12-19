import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, symlinkSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import manifest from './manifest.json' with {type: 'json'};

const here=dirname(fileURLToPath(import.meta.url)), workspace=resolve(here,'../..');
const pi=resolve(workspace,'runtimes/pi-0.85.1/node_modules/@earendil-works/pi-coding-agent');
const bridge=resolve(workspace,'.pi-agent-joye/npm/node_modules/@llblab/pi-telegram');
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const baselineMatches=(piRoot,bridgeRoot)=>Object.entries(manifest.files).every(([name, hashes])=>{
  const [kind,...parts]=name.split('/');const path=join(kind==='pi'?piRoot:bridgeRoot,...parts);
  return existsSync(path)&&hash(path)===hashes.before;
});
let baselinePi=pi,baselineBridge=bridge;
if(!baselineMatches(pi,bridge)){
  const backupRoot=resolve(workspace,'.runtime/pi-runtime-control-backup');
  const backups=existsSync(backupRoot)?readdirSync(backupRoot).sort().reverse():[];
  const match=backups.map(name=>join(backupRoot,name)).find(path=>baselineMatches(join(path,'pi'),join(path,'bridge')));
  if(!match)throw Error('No verified original baseline backup is available for isolated verification');
  baselinePi=join(match,'pi');baselineBridge=join(match,'bridge');
}
const root=mkdtempSync(resolve(workspace,'tmp/runtime-control-verify-'));
const target=join(root,'copy'), apply=resolve(here,'apply.mjs');
const run=(extra,expect=0)=>{const r=spawnSync(process.execPath,[apply,...extra],{encoding:'utf8'});assert.equal(r.status,expect,`${r.stdout}\n${r.stderr}`);return r};

// A missing or baseline-only target is not a successful verification.
run(['--target',target,'--verify'],1);
run(['--pi-baseline',baselinePi,'--bridge-baseline',baselineBridge,'--target',target]);
run(['--target',target,'--verify']);
run(['--pi-baseline',baselinePi,'--bridge-baseline',baselineBridge,'--target',target]); // idempotent

const sentinel=join(target,'keep-me.txt');writeFileSync(sentinel,'unmanaged');
run(['--pi-baseline',baselinePi,'--bridge-baseline',baselineBridge,'--target',target,'--rollback']);
assert.equal(readFileSync(sentinel,'utf8'),'unmanaged','rollback must not delete unrelated files');
run(['--target',target,'--verify'],1);

// Materialize a complete isolated Pi package, patch it, then execute the real patched queue.
const full=join(root,'full');mkdirSync(full,{recursive:true});
cpSync(pi,join(full,'pi'),{recursive:true});cpSync(bridge,join(full,'bridge'),{recursive:true});
for(const name of Object.keys(manifest.files)){
  const [kind,...parts]=name.split('/');
  cpSync(join(kind==='pi'?baselinePi:baselineBridge,...parts),join(full,kind,...parts));
}
run(['--pi-baseline',baselinePi,'--bridge-baseline',baselineBridge,'--target',full]);
const bundledCli=spawnSync(process.execPath,[join(full,'pi/dist/bundle/cli.js'),'--version'],{encoding:'utf8'});
assert.equal(bundledCli.status,0,`patched production bundle failed to start: ${bundledCli.stderr}`);
const core=await import(`${pathToFileURL(join(full,'pi/node_modules/@earendil-works/pi-agent-core/dist/agent.js')).href}?v=${Date.now()}`);
let streamed=false;
const agent=new core.Agent({streamFn:()=>{streamed=true;throw Error('invalid control reached model')}});
const rejected={role:'user',content:[{type:'text',text:'stale'}],timestamp:Date.now()};
Object.defineProperty(rejected,Symbol.for('work-pi.task-control.message.v1'),{value:{check:()=>false}});
await agent.prompt([rejected]);
assert.equal(streamed,false,'stale control input must be rejected before model execution');
agent.steer(rejected);const normal={role:'user',content:[{type:'text',text:'real user'}],timestamp:Date.now()};agent.steer(normal);
assert.deepEqual(agent.steeringQueue.drain(),[normal],'a stale queue head must not strand later user input');

const bridgeText=readFileSync(join(full,'bridge/lib/bindings.ts'),'utf8');
for(const evidence of ['internal(ctx)) return','previewRuntime.invalidate()','isInternalMessage?.(message)','bridge: true']) assert.ok(bridgeText.includes(evidence),`bridge boundary missing: ${evidence}`);
// The harness resolves the bridge's imports by walking up from the file; the junction supplies the
// installed agent-workspace dependencies. It is removed right after the run: a junction left inside
// a temporary directory that somebody later deletes recursively would delete its target.
const junction=join(root,'node_modules');
symlinkSync(resolve(workspace,'agent-workspace/node_modules'),junction,'junction');
let bridgeRun;
try{
  bridgeRun=spawnSync(process.execPath,['--import','tsx',resolve(here,'bridge-harness.ts'),join(full,'bridge/lib/bindings.ts')],{cwd:resolve(workspace,'agent-workspace'),encoding:'utf8'});
}finally{
  rmdirSync(junction);
  assert.equal(existsSync(junction),false,'the verification junction must be removed');
  assert.ok(existsSync(join(workspace,'agent-workspace/node_modules')),'the junction target must survive');
}
assert.equal(bridgeRun.status,0,`${bridgeRun.stdout}\n${bridgeRun.stderr}`);
console.log(JSON.stringify({ok:true,root,bridge:JSON.parse(bridgeRun.stdout.trim()),checks:['fixed hashes','verify fails closed','idempotent apply','non-destructive rollback','production bundle starts','core pre-model rejection','queue user priority','bridge internal silence','ordinary output recovery']}));
