import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerReviewArtifactGuard} from '../src/review-artifact-guard.ts';
test('主代理 edit/write 已提交产物被拦截，读取和独立证据文件保留',t=>{
  const root=mkdtempSync(join(tmpdir(),'artifact-guard-')),artifact=join(root,'report.md');writeFileSync(artifact,'original');
  t.after(()=>rmSync(root,{recursive:true,force:true}));let handler:any;
  registerReviewArtifactGuard({on(_event:string,fn:any){handler=fn;}} as any,()=>[artifact]);
  for(const toolName of ['edit','write'])assert.equal(handler({toolName,input:{path:'report.md'}},{cwd:root}).block,true);
  assert.equal(handler({toolName:'read',input:{path:artifact}},{cwd:root}),undefined);
  assert.equal(handler({toolName:'write',input:{path:'inspection.log'}},{cwd:root}),undefined);
});
