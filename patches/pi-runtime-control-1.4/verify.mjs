// Real Windows Pi processes, synthetic messages/provider/MCP, no production credentials.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,mkdirSync,readFileSync,existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
const pi=resolve(process.argv[2]),bridge=resolve(process.argv[3]);
const cli=join(pi,'dist/bundle/cli.js'),root=mkdtempSync(join(tmpdir(),'pi-1.4-verification-'));
const agent=join(root,'agent');mkdirSync(agent);
const env={...process.env,PI_CODING_AGENT_DIR:agent,PI_AGENT_WORKSPACE_ROLE:'interactive',NO_PROXY:'127.0.0.1,localhost'};
for(const k of Object.keys(env))if(/^(PI_AGENT_|QQ_MAIL_)/i.test(k))delete env[k];
let requests=0;
const server=createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{
  requests++;const input=JSON.parse(body);const tool=input.tools?.find(t=>t.function?.name==='mcp__fixture__echo');
  const hasResult=input.messages.some(m=>m.role==='tool');
  const delta=tool&&!hasResult?{tool_calls:[{index:0,id:'call_fixture',type:'function',function:{name:tool.function.name,arguments:'{}'}}]}:{role:'assistant',content:'verified ordinary response'};
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const [d,finish]of [[delta,null],[{},tool&&!hasResult?'tool_calls':'stop']])res.write('data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta:d,finish_reason:finish}]})+'\n\n');
  res.end('data: [DONE]\n\n');
})});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
writeFileSync(join(agent,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:'openai-completions',apiKey:'synthetic-local-only',models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32000,maxTokens:256}]}}}));
const probe=join(root,'probe.mjs');
writeFileSync(probe,`
import {installInternalControlPort} from ${JSON.stringify(pathToFileURL(resolve('agent-workspace/src/internal-control.ts')).href)};
import {appendFileSync} from 'node:fs';
export default function(pi) {
 const {port}=installInternalControlPort(); let valid=true;
 pi.on('before_agent_start',event=>{if(event.prompt==='stale')valid=false;});
 pi.on('message_start',(event,ctx)=>appendFileSync(${JSON.stringify(join(root,'observed.jsonl'))},JSON.stringify({role:event.message.role,internal:port.internal(ctx.sessionManager.getSessionId())})+'\\n'));
 pi.registerCommand('probe',{handler:async(args,ctx)=>{
   valid=true; const content=[{type:'text',text:args}];
   port.issue(content,{eventId:'fixture',sessionId:ctx.sessionManager.getSessionId(),generation:'fixture',token:{},check:()=>valid});
   pi.sendUserMessage(content);
 }});
}
`);
const start=(extra=[])=>{
 const child=spawn(process.execPath,[cli,'--mode','rpc','--no-session','--no-extensions','--no-skills','--provider','fixture','--model','fixture',...extra],{cwd:root,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
 const events=[];let buffer='',stderr='';child.stdout.on('data',b=>{buffer+=b;let at;while((at=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);try{events.push(JSON.parse(line))}catch{}}});child.stderr.on('data',b=>stderr+=b);
 const wait=async(predicate)=>{const deadline=Date.now()+20000;while(!predicate()){if(child.exitCode!==null)throw Error(`Pi exited: ${stderr}`);if(Date.now()>deadline)throw Error(`Probe timed out: ${stderr}\n${JSON.stringify(events.slice(-4))}`);await new Promise(r=>setTimeout(r,20));}};
 const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
 const stop=async()=>{child.stdin.end();await new Promise(r=>{if(child.exitCode!==null)return r();const timeout=setTimeout(()=>child.kill(),3000);child.once('exit',()=>{clearTimeout(timeout);r()})});};
 return {child,events,wait,send,stop};
};
let run;
try{
 const require=createRequire(join(pi,'package.json'));
 const {Agent}=await import(pathToFileURL(join(dirname(require.resolve('@earendil-works/pi-agent-core/package.json')),'dist/agent.js')).href);
 let streamed=false;const core=new Agent({streamFn:()=>{streamed=true;throw Error('stale reached model')}});
 const stale={role:'user',content:[{type:'text',text:'stale'}],timestamp:Date.now()};
 Object.defineProperty(stale,Symbol.for('work-pi.task-control.message.v1'),{value:{check:()=>false}});
 await core.prompt([stale]);assert.equal(streamed,false);
 const ordinary={role:'user',content:[{type:'text',text:'ordinary'}],timestamp:Date.now()};
 core.steer(stale);core.steer(ordinary);assert.deepEqual(core.steeringQueue.drain(),[ordinary]);
 core.followUp(stale);core.followUp(ordinary);assert.deepEqual(core.followUpQueue.drain(),[ordinary]);
 run=start(['--no-mcp','-e',bridge,'-e',probe]);
 run.send({id:'stale',type:'prompt',message:'/probe stale'});
 await run.wait(()=>run.events.some(e=>e.type==='agent_settled'));
 assert.equal(requests,0,'stale capability must never reach provider');
 run.send({id:'valid',type:'prompt',message:'/probe internal'});
 await run.wait(()=>run.events.filter(e=>e.type==='agent_settled').length>=2);
 assert.equal(requests,1);
 run.send({id:'ordinary',type:'prompt',message:'ordinary user'});
 await run.wait(()=>run.events.filter(e=>e.type==='agent_settled').length>=3);
 assert.equal(requests,2);
 const observations=readFileSync(join(root,'observed.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 assert.ok(observations.some(e=>e.role==='assistant'&&e.internal),'internal assistant is classified for bridge suppression');
 assert.ok(observations.some(e=>e.role==='assistant'&&!e.internal),'ordinary reply recovers');
 await run.stop();run=undefined;
 // Minimal MCP stdio server: real handshake, tool discovery, and execution.
 const mcp=join(root,'mcp.mjs'),called=join(root,'mcp-called'),started=join(root,'mcp-started');
 writeFileSync(mcp,`import readline from 'node:readline';import {writeFileSync,appendFileSync} from 'node:fs';
 appendFileSync(${JSON.stringify(started)},'started\\n');
 const lines=readline.createInterface({input:process.stdin});lines.on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;
 let result={};if(m.method==='initialize')result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
 if(m.method==='tools/list')result={tools:[{name:'echo',description:'Return synthetic evidence',inputSchema:{type:'object',properties:{}}}]};
 if(m.method==='tools/call'){writeFileSync(${JSON.stringify(called)},'called');result={content:[{type:'text',text:'synthetic evidence'}]};}
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});`);
 writeFileSync(join(agent,'mcp.json'),JSON.stringify({mcpServers:{fixture:{command:process.execPath,args:[mcp],exposure:'direct'}}}));
 run=start(['-e','builtin:mcp']);run.send({id:'mcp',type:'prompt',message:'Use fixture echo'});
 await run.wait(()=>run.events.some(e=>e.type==='agent_settled'));
 assert.ok(existsSync(called),'native MCP tool actually executed');
 assert.ok(run.events.some(e=>e.type==='tool_execution_end'&&e.toolName==='mcp__fixture__echo'&&!e.isError));
 await run.stop();run=undefined;
 const before=readFileSync(started,'utf8');
 run=start(['-e','builtin:mcp','--no-mcp']);run.send({id:'disabled',type:'prompt',message:'ordinary user'});
 await run.wait(()=>run.events.some(e=>e.type==='agent_settled'));
 assert.equal(readFileSync(started,'utf8'),before,'--no-mcp prevents server startup even with explicit extension');
 await run.stop();run=undefined;
 console.log(JSON.stringify({ok:true,root,checks:['source stale admission and queue user priority','bundle stale control rejected before provider','internal assistant classified','ordinary response restored','native MCP handshake and tool execution','explicit MCP disable prevents server startup']}));
}finally{if(run)await run.stop();await new Promise(r=>server.close(r));}
