import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {RelayInbox} from '../src/relay-inbox.ts';
import {UserInteractions,type InteractionKind} from '../src/user-interactions.ts';
import {parseInteractionReply,registerUserInteractionSurface,interactionOverview} from '../src/user-interaction-surface.ts';

function setup(t:any) {
  const root=mkdtempSync(join(tmpdir(),'user-interactions-')),path=join(root,'test.db');
  const inbox=new RelayInbox(path);let active=true;
  const store=new UserInteractions(path,inbox,()=>active);
  const source={taskId:'browser-research',runId:'session',sessionId:'session',goal:false};
  const input=(kind:InteractionKind='information')=>({key:'address',source,kind,question:'请补充目的地',continuation:'在原页面补充目的地后查询',chatId:123,botId:456,
    ...(kind==='approval'?{action:'仅发送本次已展示的预约申请'}:{}),...(kind==='takeover'?{browser:{spaceId:'7',spaceName:'original-space'}}:{})});
  t.after(()=>{store.close();inbox.close();rmSync(root,{recursive:true,force:true});});
  return {root,path,inbox,store,source,input,deactivate:()=>{active=false;}};
}

test('会话变化后旧等待仍可发现，但不迁移批准或误投其他任务',t=>{
  const {store,input,deactivate}=setup(t);
  const row=store.create(input('approval'));store.claimSend(row.id);store.sent(row.id,100);
  deactivate();
  const pending=interactionOverview(store,'new-session',()=>{throw Error('普通任务无需查正式目标');});
  assert.equal(pending.length,1);assert.equal(pending[0]?.status,'待核对');assert.match(pending[0]!.reason,/会话已变化/);
  assert.throws(()=>store.answer(row.id,'approve',{chatId:123,messageId:100,answerId:'new-reply'}),/会话变化/);
  assert.equal(store.get(row.id)?.state,'waiting');
});
test('重复请求和发送领取不会重复发消息，批准范围不能事后修改',t=>{
  const {store,input}=setup(t);const row=store.create(input('approval'));
  assert.equal(store.create(input('approval')).id,row.id);
  assert.equal(store.claimSend(row.id),true);assert.equal(store.claimSend(row.id),false);
  assert.equal(store.get(row.id)?.delivery,'unknown');
  assert.throws(()=>store.create({...input('approval'),action:'支付另一笔订单'}),/不能修改/);
  store.sent(row.id,100);assert.equal(store.get(row.id)?.delivery,'sent');
});
test('普通字段回复保存原任务和剩余工作，只产生一个 Relay 事件',t=>{
  const {store,inbox,input}=setup(t);const row=store.create(input());store.claimSend(row.id);store.sent(row.id,100);
  const evidence={chatId:123,messageId:100,answerId:'message:200'};
  assert.equal(store.answer(row.id,'杭州',evidence),true);
  assert.equal(store.answer(row.id,'杭州',evidence),false);
  store.flush();store.flush();assert.equal(inbox.listPending().length,1);
  const event=inbox.listPending()[0];assert.equal(store.valid(event),true);
  assert.match(store.render(event),/杭州/);assert.match(store.render(event),/在原页面补充目的地后查询/);
  assert.match(store.render(event),/未知提交不重放/);
});

test('原回复已保存真实处置后不再显示已回答待接续，历史记录保留',t=>{
  const {store,inbox,input}=setup(t),row=store.create(input());store.claimSend(row.id);store.sent(row.id,100);
  store.answer(row.id,'杭州',{chatId:123,messageId:100,answerId:'message:200'});
  const event=inbox.listPending()[0],owner={sessionId:'session',generation:'generation',pid:process.pid};
  assert.equal(store.pending().length,1);
  const claim=inbox.claim(event.id,owner)!;inbox.consume(event.id,claim.token,{sessionId:'session'});
  assert.equal(store.pending().length,1);
  inbox.complete(event.id,{kind:'verified',evidence:'已完成原字段查询并保存实际结果',summary:'目的地字段已按用户回复补全'},{...owner,token:claim.token});
  assert.equal(store.pending().length,0);
  assert.equal(store.get(row.id)?.answer,'杭州');
});
test('错误消息、错误私聊、未知投递和无范围批准都不能提供授权',t=>{
  const {store,input}=setup(t);
  assert.throws(()=>store.create({...input('approval'),action:''}),/具体动作/);
  const row=store.create(input('approval'));
  assert.throws(()=>store.answer(row.id,'approve',{chatId:123,messageId:100,answerId:'a'}),/原消息/);
  store.claimSend(row.id);store.sent(row.id,100);
  assert.throws(()=>store.answer(row.id,'approve',{chatId:999,messageId:100,answerId:'a'}),/原消息/);
  assert.throws(()=>store.answer(row.id,'随便操作',{chatId:123,messageId:100,answerId:'a'}),/按钮/);
  store.answer(row.id,'approve',{chatId:123,messageId:100,answerId:'a'});
  assert.equal(store.get(row.id)?.answer,'approve');
});
test('接管必须绑定原空间，取消按钮不会转成批准或自动重启 Worker',t=>{
  const {store,inbox,input}=setup(t);
  assert.throws(()=>store.create({...input('takeover'),browser:undefined}),/原 ego 空间/);
  const row=store.create(input('takeover'));store.claimSend(row.id);store.sent(row.id,100);
  store.answer(row.id,'reject',{chatId:123,messageId:100,answerId:'button:reject'});
  assert.equal(store.get(row.id)?.state,'cancelled');
  const text=store.render(inbox.listPending()[0]);assert.match(text,/停止所提动作/);assert.match(text,/不重启 Worker/);
  assert.equal(store.get(row.id)?.browser?.spaceId,'7');
});
test('任务取消、会话变更和迟到回复不会唤醒新任务',t=>{
  const {store,inbox,input,deactivate}=setup(t);const row=store.create(input());store.claimSend(row.id);store.sent(row.id,100);
  deactivate();assert.throws(()=>store.answer(row.id,'迟到',{chatId:123,messageId:100,answerId:'late'}),/任务已结束或会话变化/);
  store.flush();assert.equal(inbox.listPending().length,0);
});
test('已回答之后取消任务，已排队事件也会失效',t=>{
  const {store,inbox,input,deactivate}=setup(t);const row=store.create(input());store.claimSend(row.id);store.sent(row.id,100);
  store.answer(row.id,'杭州',{chatId:123,messageId:100,answerId:'a'});
  const event=inbox.listPending()[0];deactivate();assert.equal(store.valid(event),false);
  assert.throws(()=>store.render(event),/已经失效/);
});
test('保存回复后入队中断：数据库重开可补入同一事件，未确认发送不重发',t=>{
  const {store,path,input,inbox}=setup(t);const row=store.create(input());store.claimSend(row.id);
  const reopened=new UserInteractions(path,inbox,()=>true);
  try {
    assert.equal(reopened.claimSend(row.id),false);reopened.sent(row.id,100);
    const original=inbox.enqueue.bind(inbox);inbox.enqueue=()=>{throw Error('queue unavailable');};
    assert.throws(()=>reopened.answer(row.id,'杭州',{chatId:123,messageId:100,answerId:'reply'}),/queue unavailable/);
    inbox.enqueue=original;reopened.flush();reopened.flush();
    assert.equal(inbox.listPending().length,1);assert.equal(reopened.get(row.id)?.answer,'杭州');
  }finally{reopened.close();}
});
test('用户回复识别严格检查私聊、Bot 原消息、转发和编辑来源',()=>{
  const good={message:{message_id:200,from:{id:123,is_bot:false},chat:{id:123,type:'private'},text:'杭州',reply_to_message:{message_id:100,from:{id:456}}}};
  assert.deepEqual(parseInteractionReply(good,123,456),{chatId:123,messageId:100,answerId:'message:200',text:'杭州'});
  assert.equal(parseInteractionReply({...good,message:{...good.message,forward_origin:{type:'user'}}},123,456),undefined);
  assert.equal(parseInteractionReply({...good,message:{...good.message,chat:{id:123,type:'group'}}},123,456),undefined);
  assert.equal(parseInteractionReply({...good,message:{...good.message,from:{id:999,is_bot:false}}},123,456),undefined);
  assert.equal(parseInteractionReply({edited_message:good.message},123,456),undefined);
  assert.equal(parseInteractionReply({...good,message:{...good.message,reply_to_message:{message_id:100,from:{id:777}}}},123,456),undefined);
});
test('普通结果文本只发送一次，不变成等待用户或重复唤醒事件',t=>{
  const {store,inbox,input}=setup(t);const row=store.create(input('message'));
  assert.equal(store.claimSend(row.id),true);store.sent(row.id,100);
  assert.equal(store.get(row.id)?.state,'completed');assert.equal(store.claimSend(row.id),false);
  assert.equal(store.answer(row.id,'收到',{chatId:123,messageId:100,answerId:'reply'}),false);
  store.flush();assert.equal(inbox.listPending().length,0);
});
test('用户在接续前更正字段，旧回复事件失效，新事件保存新值',t=>{
  const {store,inbox,input}=setup(t);const row=store.create(input());store.claimSend(row.id);store.sent(row.id,100);
  store.answer(row.id,'杭州',{chatId:123,messageId:100,answerId:'reply:1'});const previous=inbox.listPending()[0];
  store.answer(row.id,'苏州',{chatId:123,messageId:100,answerId:'reply:2'});
  assert.equal(store.valid(previous),false);assert.equal(store.get(row.id)?.answer,'苏州');
  const current=inbox.listPending().find(event=>store.valid(event));assert.ok(current);assert.match(store.render(current),/苏州/);
});
test('模拟 Telegram：主 Pi 请求、直接回复、持久 Relay 接回且无重复用户回合',async t=>{
  const {root,store,inbox}=setup(t);writeFileSync(join(root,'telegram.json'),JSON.stringify({profiles:{default:{allowedUserId:123,botId:456}}}));
  let tool:any,handler:any;const sent:any[]=[];
  const surface=registerUserInteractionSurface({registerTool(value:any){tool=value;}} as any,store,root,
    {ready:()=>true,session:()=> 'session',goal:()=>({activeRunId:'run',status:'running'}),error:()=>{}},
    {send:async(view:any)=>{sent.push(view);return {ok:true,value:{target:{chatId:123},messageIds:[100]}};},section:()=>()=>{},diagnostics:()=>[{id:'work-pi.user-interactions',token:'test'}],updates:(value:any)=>{handler=value;return ()=>{};}} as any);
  try {
    surface.attach();
    const params={key:'date',task_id:'browser-research',kind:'information',question:'哪天出发？',continuation:'在原网页补上日期后继续查询'};
    const context={sessionManager:{getSessionId:()=> 'session'}};
    const first=await tool.execute('call',params,undefined,undefined,context);
    await tool.execute('repeat',params,undefined,undefined,context);assert.equal(sent.length,1);
    assert.doesNotMatch(sent[0].text,/browser-research|session/);
    const update={message:{message_id:200,from:{id:123},chat:{id:123,type:'private'},text:'周四',reply_to_message:{message_id:100,from:{id:456}}}};
    assert.equal(await handler(update,{assertCurrent(){}}),'consume');
    assert.equal(await handler(update,{assertCurrent(){}}),'consume');
    assert.equal(store.get(first.details.id)?.answer,'周四');assert.equal(inbox.listPending().length,1);
    assert.match(store.render(inbox.listPending()[0]),/原网页补上日期/);
    await assert.rejects(()=>tool.execute('takeover',{...params,key:'login',kind:'takeover'},undefined,undefined,context),/接管必须引用/);
    await assert.rejects(()=>tool.execute('bypass',{...params,key:'result',kind:'message',goal_id:'formal',run_id:'run'},undefined,undefined,context),/验收投递协议/);
  }finally{surface.dispose();}
});
test('模拟 Telegram：批准按钮绑定原消息并展示具体动作，重复点击只入队一次',async t=>{
  const {root,store,inbox}=setup(t);writeFileSync(join(root,'telegram.json'),JSON.stringify({profiles:{default:{allowedUserId:123,botId:456}}}));
  let tool:any,section:any;const sent:any[]=[];
  const surface=registerUserInteractionSurface({registerTool(value:any){tool=value;}} as any,store,root,
    {ready:()=>true,session:()=> 'session',goal:()=>({activeRunId:'run',status:'running'}),error:()=>{}},
    {send:async(view:any)=>{sent.push(view);return {ok:true,value:{target:{chatId:123},messageIds:[100]}};},section:(value:any)=>{section=value;return ()=>{};},diagnostics:()=>[{id:'work-pi.user-interactions',token:'test'}],updates:()=>()=>{}} as any);
  try {
    surface.attach();const result=await tool.execute('call',{key:'send',task_id:'browser-research',kind:'approval',question:'是否提交这份申请？',continuation:'仅提交已展示的申请',action:'提交本次预约申请，不付款'},undefined,undefined,{sessionManager:{getSessionId:()=> 'session'}});
    assert.match(sent[0].text,/提交本次预约申请，不付款/);assert.equal(sent[0].replyMarkup.inline_keyboard[0][0].text,'同意这次操作');
    assert.ok(sent[0].replyMarkup.inline_keyboard[0][0].callback_data.length<=64);
    const context={action:'approve',payload:result.details.id,chatId:123,messageId:100,answerCallback:async()=>{},edit:async()=>{}};
    await section.handleCallback({...context,messageId:99});assert.equal(store.get(result.details.id)?.state,'waiting');
    await section.handleCallback(context);await section.handleCallback(context);assert.equal(inbox.listPending().length,1);
    assert.equal(store.get(result.details.id)?.answer,'approve');
  }finally{surface.dispose();}
});

test('无损迁移旧 user_interactions 表并按来源渠道透传 originChannel/originTarget 到 RelayInbox',t=>{
  const root=mkdtempSync(join(tmpdir(),'user-interactions-migrate-'));
  const dbPath=join(root,'legacy.db');
  const source={taskId:'task-legacy',runId:'session',sessionId:'session',goal:false};
  const now=Date.now();
  // 模拟不含 origin_channel / origin_target_json 的历史表与存量记录
  const legacyDb=new DatabaseSync(dbPath);
  legacyDb.exec(`CREATE TABLE user_interactions (
    id TEXT PRIMARY KEY,request_key TEXT NOT NULL,source_json TEXT NOT NULL,kind TEXT NOT NULL,
    question TEXT NOT NULL,continuation TEXT NOT NULL,action TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'waiting',
    chat_id INTEGER NOT NULL,bot_id INTEGER NOT NULL,message_id INTEGER,delivery TEXT NOT NULL DEFAULT 'pending',
    answer TEXT,answer_id TEXT,browser_json TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
    UNIQUE(source_json,request_key));`);
  legacyDb.prepare(
    `INSERT INTO user_interactions (id,request_key,source_json,kind,question,continuation,action,state,chat_id,bot_id,message_id,delivery,browser_json,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,'waiting',123,456,100,'sent','null',?,?)`,
  ).run('legacy-1','k-legacy',JSON.stringify(source),'information','旧问题','继续旧任务','',now,now);
  legacyDb.close();

  const inbox=new RelayInbox(dbPath);
  const store=new UserInteractions(dbPath,inbox,()=>true);
  t.after(()=>{store.close();inbox.close();rmSync(root,{recursive:true,force:true});});

  // 1. 历史记录默认归属 telegram，回答后进入 telegram 队列
  const legacyRow=store.get('legacy-1');
  assert.ok(legacyRow);
  assert.equal(legacyRow.originChannel,'telegram');
  assert.equal(legacyRow.originTarget,null);
  assert.equal(store.answer('legacy-1','旧答复',{chatId:123,messageId:100,answerId:'reply:legacy'}),true);
  assert.equal(inbox.listPendingForChannels(['telegram'],10).length,1);
  assert.equal(inbox.listPendingForChannels(['feishu'],10).length,0);

  // 2. 飞书来源记录持久化 originChannel='feishu' 与 originTarget，并透传到 RelayInbox
  const fsRow=store.create({
    key:'k-feishu',
    source:{taskId:'task-fs',runId:'session',sessionId:'session',goal:false},
    kind:'approval',
    question:'是否执行飞书审批？',
    continuation:'批准后继续',
    action:'发布构建产物',
    chatId:987654,
    botId:0,
    originChannel:'feishu',
    originTarget:{chatId:'oc_fs_migrate',rootMessageId:'om_fs_migrate'},
  });
  assert.equal(fsRow.originChannel,'feishu');
  assert.deepEqual(fsRow.originTarget,{chatId:'oc_fs_migrate',rootMessageId:'om_fs_migrate'});
  store.claimSend(fsRow.id);
  store.sent(fsRow.id,1);
  assert.equal(store.answer(fsRow.id,'approve',{chatId:987654,messageId:1,answerId:'feishu-card:approve'}),true);
  store.flush();

  const fsEvents=inbox.listPendingForChannels(['feishu'],10);
  assert.equal(fsEvents.length,1);
  assert.equal(fsEvents[0]?.originChannel,'feishu');
  assert.equal(fsEvents[0]?.originTarget?.chatId,'oc_fs_migrate');
  assert.equal(fsEvents[0]?.originTarget?.rootMessageId,'om_fs_migrate');
  // Telegram 队列仍只包含历史那 1 条，绝不混入飞书事件
  assert.equal(inbox.listPendingForChannels(['telegram'],10).length,1);
});
