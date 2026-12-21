import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TaskWorkspaces, runGit } from '../src/task-workspace.ts';
import { canonicalPath } from '../src/fs-paths.mjs';
import { DeliveryProtocol } from '../src/delivery-protocol.ts';
import { GoalOrchestrator } from '../src/goal-orchestrator.ts';
import { HerdrClient } from '../src/herdr.ts';

function fixture(t: any) {
  const root=mkdtempSync(join(tmpdir(),'work-pi-isolation-中文 空格-'));
  const source=join(root,'源项目'),state=join(root,'状态');mkdirSync(source);
  runGit(source,['init']);runGit(source,['config','user.name','fixture']);runGit(source,['config','user.email','fixture@example.test']);
  writeFileSync(join(source,'same.txt'),'base');runGit(source,['add','.']);runGit(source,['commit','-m','baseline']);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {root,source,state,manager:new TaskWorkspaces(state)};
}
test('两个真实 Git worktree 修改同名文件不影响彼此或源目录，重新实例化复用原绑定',t=>{
  const f=fixture(t),a=f.manager.prepare('a',f.source),b=f.manager.prepare('b',f.source);
  writeFileSync(join(a,'same.txt'),'A');writeFileSync(join(b,'same.txt'),'B');
  assert.equal(readFileSync(join(f.source,'same.txt'),'utf8'),'base');
  assert.equal(readFileSync(join(a,'same.txt'),'utf8'),'A');assert.equal(readFileSync(join(b,'same.txt'),'utf8'),'B');
  assert.equal(new TaskWorkspaces(f.state).prepare('a',f.source),a);
  assert.equal(f.manager.get('a')?.branch,'codex/task-a');
});
test('脏源目录需明确基线，不会复制未提交文件；之后不能更换基线或仓库',t=>{
  const f=fixture(t);writeFileSync(join(f.source,'same.txt'),'uncommitted');
  assert.throws(()=>f.manager.prepare('a',f.source),/基线待确定/);
  const cwd=f.manager.prepare('a',f.source,'HEAD');assert.equal(readFileSync(join(cwd,'same.txt'),'utf8'),'base');
  assert.equal(readFileSync(join(f.source,'same.txt'),'utf8'),'uncommitted');
  assert.throws(()=>f.manager.prepare('a',f.root),/其他工作目录/);
});
test('Git 创建成功但回执丢失仅对账，未知创建不重新发命令',t=>{
  const f=fixture(t);let adds=0;
  const manager=new TaskWorkspaces(f.state,(cwd,args)=>{
    const result=runGit(cwd,args);if(args[0]==='worktree'&&args[1]==='add'){adds++;throw Error('lost response');}return result;
  });
  assert.throws(()=>manager.prepare('a',f.source),/lost response/);
  assert.equal(manager.get('a')?.state,'intent');manager.prepare('a',f.source);assert.equal(adds,1);
  const failed=new TaskWorkspaces(f.state,(cwd,args)=>{
    if(args[0]==='worktree'&&args[1]==='add'){adds++;throw Error('unconfirmed');}return runGit(cwd,args);
  });
  assert.throws(()=>failed.prepare('b',f.source),/unconfirmed/);
  assert.throws(()=>failed.prepare('b',f.source),/不自动重建/);assert.equal(adds,2);
});
test('隔离目录切换分支后拒绝复用',t=>{
  const f=fixture(t),cwd=f.manager.prepare('a',f.source);runGit(cwd,['checkout','-b','unexpected']);
  assert.throws(()=>f.manager.prepare('a',f.source),/身份不匹配/);
});

test('原路径被另一同名分支仓库替换时拒绝复用',t=>{
  const f=fixture(t),cwd=f.manager.prepare('a',f.source);
  renameSync(cwd,`${cwd}-moved`);mkdirSync(cwd);
  runGit(cwd,['init']);runGit(cwd,['config','user.name','fixture']);runGit(cwd,['config','user.email','fixture@example.test']);
  writeFileSync(join(cwd,'file'),'different');runGit(cwd,['add','.']);runGit(cwd,['commit','-m','replacement']);
  runGit(cwd,['checkout','-b','codex/task-a']);
  assert.throws(()=>f.manager.prepare('a',f.source),/身份不匹配/);
});
test('实际执行入口将隔离 cwd 及分支证据传给 Worker',async t=>{
  const f=fixture(t),protocol=new DeliveryProtocol(join(f.root,'test.db'));
  try {
  const goal=protocol.createGoal({title:'isolate',instruction:'edit same.txt',acceptance:[{text:'changed'}]});
  const runner:any={read(){throw Error('not reached');},async run(request:any){
    assert.notEqual(request.cwd,f.source);assert.match(request.prompt,/codex\/task-/);
    writeFileSync(join(request.cwd,'same.txt'),'worker');throw Error('fixture stop');
  }};
  const orchestrator=new GoalOrchestrator(protocol,new HerdrClient(),f.source,f.state,runner);
  await assert.rejects(orchestrator.execute(goal.id,1000,f.source),/fixture stop/);
  assert.equal(readFileSync(join(f.source,'same.txt'),'utf8'),'base');
  assert.equal(protocol.getActiveRun(goal.id).workspace,orchestrator.workspaces.get(goal.id)?.cwd);
  } finally { protocol.close(); }
});

test('非 Git 目录持久占用及父子目录冲突，确认取消后归档保留文件并释放占用',t=>{
  const root=mkdtempSync(join(tmpdir(),'non-git-workspace-')),source=join(root,'project');mkdirSync(source);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const manager=new TaskWorkspaces(join(root,'state'));
  manager.prepare('a',source);mkdirSync(join(source,'child'));
  assert.throws(()=>new TaskWorkspaces(manager.stateRoot).prepare('b',join(source,'child')),/占用/);
  assert.throws(()=>manager.archive('a',{getGoal:()=>({status:'cancelling',delivery:null}),executionOwned:()=>false}),/已确认取消/);
  manager.archive('a',{getGoal:()=>({status:'cancelled',delivery:null}),executionOwned:()=>false});
  // 返回的是系统最终路径：CI 的临时目录是 8.3 短名，按目录身份比较。
  assert.equal(canonicalPath(manager.prepare('b',source)),canonicalPath(source));
  assert.throws(()=>manager.prepare('a',source),/已归档/);
});

test('常驻代码执行仅接管专属 worktree，保留已有分支且拒绝二次占用',t=>{
  const f=fixture(t);
  assert.throws(()=>f.manager.prepare('main',f.source,undefined,true),/专属 Git worktree/);
  const dedicated=join(f.root,'专属工作区');runGit(f.source,['worktree','add','-b','codex/existing',dedicated,'HEAD']);
  assert.equal(canonicalPath(f.manager.prepare('a',dedicated,undefined,true)),canonicalPath(dedicated));
  assert.equal(f.manager.get('a')?.branch,'codex/existing');
  assert.throws(()=>f.manager.prepare('b',dedicated,undefined,true),/占用/);
  renameSync(dedicated,`${dedicated}-moved`);mkdirSync(dedicated);
  runGit(dedicated,['init']);runGit(dedicated,['config','user.name','fixture']);runGit(dedicated,['config','user.email','fixture@example.test']);
  writeFileSync(join(dedicated,'file'),'replacement');runGit(dedicated,['add','.']);runGit(dedicated,['commit','-m','replacement']);
  runGit(dedicated,['checkout','-b','codex/existing']);
  assert.throws(()=>f.manager.prepare('a',dedicated),/身份不匹配/);
});

test('显式基线也不能让复用目录携带未声明的未提交修改',t=>{
  const f=fixture(t),dedicated=join(f.root,'existing');runGit(f.source,['worktree','add','-b','codex/existing',dedicated,'HEAD']);
  writeFileSync(join(dedicated,'same.txt'),'uncommitted');
  assert.throws(()=>f.manager.prepare('a',dedicated,'HEAD',true),/必须干净/);
  assert.equal(f.manager.get('a'),undefined);
});
