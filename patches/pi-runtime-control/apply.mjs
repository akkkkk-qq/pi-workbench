import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AFTER, BASELINES, EDITS, PATCH_ID, patchText} from './patch.mjs';

const args=process.argv.slice(2), value=n=>{const i=args.indexOf(`--${n}`);return i<0?undefined:args[i+1]}, flag=n=>args.includes(`--${n}`);
const here=dirname(fileURLToPath(import.meta.url)), workspace=resolve(here,'../..');
const target=value('target')&&resolve(value('target')), pi=value('pi-baseline')&&resolve(value('pi-baseline')), bridge=value('bridge-baseline')&&resolve(value('bridge-baseline'));
if(!target||!isAbsolute(target)) throw Error('--target absolute path required');
const rel=relative(workspace,target); if(rel.startsWith('..'+sep)||rel==='..'||rel==='') throw Error('target must be a dedicated path inside the workspace');
const allowed=[resolve(workspace,'tmp'),resolve(workspace,'.runtime')];
if(!allowed.some(root=>target===root||(!relative(root,target).startsWith('..'+sep)&&relative(root,target)!=='..'))) throw Error('target must be under workspace tmp/ or .runtime/');
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const sourceFor=k=>k.startsWith('pi/')?resolve(pi,k.slice(3)):resolve(bridge,k.slice(7));
const targetFor=k=>resolve(target,k);
const state=()=>Object.fromEntries(Object.keys(BASELINES.files).map(k=>{const p=targetFor(k);if(!existsSync(p))return[k,'missing'];const got=hash(p);return[k,got===BASELINES.files[k]?'baseline':AFTER[k]&&got===AFTER[k]?'after':`unknown:${got}`]}));
const assertBaselines=()=>{if(!pi||!bridge)throw Error('both --pi-baseline and --bridge-baseline required');for(const[k,want]of Object.entries(BASELINES.files)){const p=sourceFor(k);if(!existsSync(p)||hash(p)!==want)throw Error(`baseline mismatch: ${k}`)}};
if(flag('verify')){const report=state(),ok=Object.values(report).every(x=>x==='after');console.log(JSON.stringify(report,null,2));process.exit(ok?0:1)}
assertBaselines();
if(flag('rollback')){for(const k of Object.keys(BASELINES.files)){const to=targetFor(k);mkdirSync(dirname(to),{recursive:true});cpSync(sourceFor(k),to)}console.log(JSON.stringify({patchId:PATCH_ID,state:state()}));process.exit(0)}
const before=state();if(Object.values(before).every(x=>x==='after')){console.log('already applied');process.exit(0)}
if(!Object.values(before).every(x=>x==='baseline'||x==='missing'))throw Error(`target contains foreign edits: ${JSON.stringify(before)}`);
const outputs=new Map();for(const k of Object.keys(EDITS)){const from=existsSync(targetFor(k))?targetFor(k):sourceFor(k);outputs.set(k,patchText(k,readFileSync(from,'utf8')))}
for(const[k,text]of outputs){const to=targetFor(k);mkdirSync(dirname(to),{recursive:true});writeFileSync(to,text)}
console.log(JSON.stringify({patchId:PATCH_ID,state:state()},null,2));
