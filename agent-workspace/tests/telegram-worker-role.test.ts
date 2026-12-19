import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
// @ts-ignore 补丁模块与安装器共用，保留原生 mjs 入口。
import {patchText} from '../../patches/pi-runtime-control-1.4/patch.mjs';

const original = `/**
 * Telegram package entrypoint
 * Zones: telegram, pi agent, public API
 * Re-exports the extension composition root without owning runtime wiring.
 */

export { default } from "./lib/extension.ts";
`.replaceAll("\n", "\r\n");

test('Telegram Worker 入口不调用桥接工厂，其他角色透传原参数和结果', () => {
  const patched=patchText('bridgeEntry',original);
  const js=ts.transpile(patched,{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022})
    .replace('import telegramExtension from "./lib/extension.ts";','')
    .replace('export default function','function');
  for(const role of ['worker','main','interactive',undefined]) {
    let calls=0;
    const pi={registerTool(){throw Error('不应在测试中注册工具');}};
    const factory=(...args:unknown[])=>{calls++;assert.deepEqual(args,[pi]);return 'upstream';};
    const entry=new Function('process','telegramExtension',js+';return workerAwareTelegram;')(
      {env:{PI_AGENT_WORKSPACE_ROLE:role}},factory);
    assert.equal(entry(pi),role==='worker'?undefined:'upstream');
    assert.equal(calls,role==='worker'?0:1);
  }
});

test('Telegram 入口补丁与安装清单哈希一致，不匹配的入口不能套用', () => {
  const manifest=JSON.parse(readFileSync(new URL('../../patches/pi-runtime-control-1.4/manifest.json',import.meta.url),'utf8'));
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  assert.equal(hash(original),manifest.bridgeEntry.before);
  assert.equal(hash(patchText('bridgeEntry',original)),manifest.bridgeEntry.after);
  assert.throws(()=>patchText('bridgeEntry','other entry'),/Anchor count/);
});
