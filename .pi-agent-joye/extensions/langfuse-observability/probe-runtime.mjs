/** 真实 Pi + 本地延迟模型/OTLP 接收器；不读取真实会话或凭据。 */
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,symlinkSync,readFileSync,realpathSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';

const extensionDir=dirname(fileURLToPath(import.meta.url));
const workRoot=process.env.WORK_PI_ROOT||resolve(extensionDir,'..','..','..');
const runtimePackage=join(workRoot,'pi-current/node_modules/@earendil-works/pi-coding-agent');
const pkg=JSON.parse(readFileSync(join(runtimePackage,'package.json'),'utf8'));
const cli=realpathSync(resolve(runtimePackage,typeof pkg.bin==='string'?pkg.bin:pkg.bin.pi));
const fixture=mkdtempSync(join(tmpdir(),'langfuse-runtime-timing-'));
const agent=join(fixture,'agent'),project=join(fixture,'project'),extension=join(fixture,'extension');
for(const dir of [agent,project,extension])mkdirSync(dir);
copyFileSync(join(extensionDir,'index.ts'),join(extension,'index.ts'));
// 仅在测试临时目录链接既有依赖，不安装、不修改真实依赖目录。
const dependencies=join(workRoot,'.pi-agent-joye/extensions/langfuse-observability/node_modules');
symlinkSync(dependencies,join(extension,'node_modules'),'junction');

const spans=[],serverTimes={},events=[];let notify=()=>{};
const attributeValue=v=>v?.stringValue??v?.boolValue??(v?.intValue!==undefined?Number(v.intValue):v?.doubleValue);
const collector=createServer((request,response)=>{
 const chunks=[];request.on('data',b=>chunks.push(b));request.on('end',()=>{
  const bytes=Buffer.concat(chunks),body=JSON.parse((request.headers['content-encoding']==='gzip'?gunzipSync(bytes):bytes).toString('utf8'));
  for(const resource of body.resourceSpans||[])for(const scope of resource.scopeSpans||[])for(const span of scope.spans||[])spans.push({
   id:span.spanId,parent:span.parentSpanId,name:span.name,start:Number(BigInt(span.startTimeUnixNano)/1000000n),end:Number(BigInt(span.endTimeUnixNano)/1000000n),
   attributes:Object.fromEntries((span.attributes||[]).map(x=>[x.key,attributeValue(x.value)])),
  });
  response.writeHead(200,{'content-type':'application/json'});response.end('{}');notify();
 });
});
const provider=createServer((request,response)=>{
 request.resume();request.on('end',()=>{
  serverTimes.request=Date.now();
  setTimeout(()=>{
   serverTimes.headers=Date.now();response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});response.flushHeaders();
   const chunk=(delta,finish=null,usage)=>`data: ${JSON.stringify({id:'chatcmpl-isolated',object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model:'mock-model',choices:[{index:0,delta,finish_reason:finish}],...(usage?{usage}:{})})}\n\n`;
   response.write(chunk({role:'assistant',content:' '}));
   setTimeout(()=>{serverTimes.thinking=Date.now();response.write(chunk({reasoning_content:'PRIVATE-THINKING-MUST-NOT-EXPORT'}));},40);
   setTimeout(()=>{serverTimes.text=Date.now();response.write(chunk({content:'RUNTIME_TIMING_OK'}));},90);
   setTimeout(()=>{serverTimes.end=Date.now();response.write(chunk({},'stop',{prompt_tokens:20,completion_tokens:8,total_tokens:28}));response.end('data: [DONE]\n\n');},130);
  },120);
 });
});
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
await listen(collector);await listen(provider);
const collectorUrl=`http://127.0.0.1:${collector.address().port}`;
writeFileSync(join(agent,'settings.json'),JSON.stringify({quietStartup:true,retry:{enabled:false},compaction:{enabled:false}}));
writeFileSync(join(agent,'models.json'),JSON.stringify({providers:{mock:{baseUrl:`http://127.0.0.1:${provider.address().port}/v1`,api:'openai-completions',apiKey:'mock-only',models:[{id:'mock-model',name:'Isolated timing model',reasoning:true,input:['text'],contextWindow:8192,maxTokens:1024}]}}}));
const preparation=join(fixture,'preparation.mjs');
writeFileSync(preparation,`import {mkdirSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
export default function(pi){pi.on('before_agent_start',async()=>{await new Promise(r=>setTimeout(r,90));const dir=join(process.env.PI_CODING_AGENT_DIR,'tmp');mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'memory-status.json'),JSON.stringify({memoryContext:{processId:process.pid,mode:'automatic'},mem0:{lastSuccessAt:new Date().toISOString(),totalDurationMs:80,ok:true}}));});pi.on('agent_end',async()=>{await new Promise(r=>setTimeout(r,80));});}`);

// SDK 的批量间隔单位为秒；缩短的仅是隔离测试进程的导出间隔。
const env={...process.env,PI_CODING_AGENT_DIR:agent,PI_AGENT_WORKSPACE_ROLE:'interactive',PI_OFFLINE:'1',LANGFUSE_BASE_URL:collectorUrl,LANGFUSE_PUBLIC_KEY:'pk-lf-local-probe',LANGFUSE_SECRET_KEY:'sk-lf-local-probe',LANGFUSE_FLUSH_INTERVAL:'0.1',NO_PROXY:'127.0.0.1,localhost'};
for(const k of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])delete env[k];
const child=spawn(process.execPath,[cli,'--mode','rpc','--no-session','--no-extensions','-e',preparation,'-e',join(extension,'index.ts'),'--no-skills','--no-context-files','--no-tools','--no-prompt-templates','--no-themes','--provider','mock','--model','mock-model','--thinking','high','--system-prompt','Isolated timing probe.'],{cwd:project,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
let buffer='',closed=false,ready=false,settled=false,stderrCode;
child.on('close',()=>{closed=true;notify();});
child.on('error',e=>{stderrCode=e.code;notify();});
child.stderr.on('data',data=>{stderrCode??=String(data).match(/ERR_[A-Z_]+/)?.[0];});
child.stdout.on('data',data=>{
 buffer+=data;let index;
 while((index=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,index);buffer=buffer.slice(index+1);let e;try{e=JSON.parse(line);}catch{continue;}
  events.push({type:e.type,at:Date.now()});
  if(e.type==='response'&&e.command==='get_state'){ready=e.success!==false;}
  if(e.type==='agent_settled')settled=true;
  notify();
 }
});
const waitFor=(predicate,label,timeout=20000)=>new Promise((resolve,reject)=>{
 const timer=setTimeout(()=>{notify=()=>{};reject(Error(`Timed out: ${label}; ${stderrCode||'no error code'}`));},timeout);
 notify=()=>{if(predicate()){clearTimeout(timer);notify=()=>{};resolve();}else if(closed){clearTimeout(timer);notify=()=>{};reject(Error(`Pi exited before ${label}; ${stderrCode||'no error code'}`));}};notify();
});
try{
 child.stdin.write(JSON.stringify({id:'state',type:'get_state'})+'\n');await waitFor(()=>ready,'RPC readiness');
 child.stdin.write(JSON.stringify({id:'prompt',type:'prompt',message:'RUNTIME_TIMING_QUESTION'})+'\n');
 await waitFor(()=>spans.some(s=>s.name==='Telemetry flush')&&spans.some(s=>s.name==='Pi agent request'),'complete OTLP export');
 const pick=name=>spans.find(s=>s.name===name),duration=s=>s.end-s.start;
 const root=pick('Pi agent request'),generation=pick('Model response'),wait=pick('Provider response wait'),input=pick('Input preparation');
 const metadata=Object.fromEntries(Object.entries(generation.attributes).filter(([k])=>k.startsWith('langfuse.observation.metadata.')).map(([k,v])=>[k.slice('langfuse.observation.metadata.'.length),v]));
 assert.ok(input&&duration(input)>=85,'input preparation must include the prior extension delay');
 assert.equal(duration(pick('Memory recall')),80,'reported recall remains a separate span');
 assert.ok(wait&&duration(wait)>=110,'provider header wait must not be omitted');
 assert.ok(duration(generation)>=240,'generation must start before headers');
 assert.ok(Number(metadata.firstStreamDeltaMs)<Number(metadata.firstTextLatencyMs),'thinking is not visible first text');
 assert.ok(metadata.firstTextLatencyMs>=195,'visible first text includes header/thinking wait');
 assert.ok(duration(pick('Visible text output'))>=30,'output phase must be separate');
 assert.ok(duration(pick('Post-response cleanup'))>=75,'cleanup includes agent_end delay');
 assert.ok(pick('Telemetry flush').end<=root.end,'flush must be inside root timing');
 const serialized=JSON.stringify(spans);assert.ok(!serialized.includes('PRIVATE-THINKING-MUST-NOT-EXPORT'));
 assert.ok(spans.every(s=>!s.parent||spans.some(parent=>parent.id===s.parent&&s.start>=parent.start&&s.end<=parent.end)),'all child spans are bounded by their parents');
 console.log(JSON.stringify({passed:true,scope:'Real Pi runtime, local synthetic provider and collector only',fixture,rpcSettledObserved:settled,rootMs:duration(root),inputPreparationMs:duration(input),memoryRecallMs:duration(pick('Memory recall')),generationMs:duration(generation),headerWaitMs:duration(wait),firstDeltaMs:metadata.firstStreamDeltaMs,firstVisibleTextMs:metadata.firstTextLatencyMs,outputMs:duration(pick('Visible text output')),cleanupMs:duration(pick('Post-response cleanup')),flushMs:duration(pick('Telemetry flush')),spans:spans.length},null,2));
}finally{
 child.stdin.end();
 if(!closed)await new Promise(resolve=>{const timer=setTimeout(()=>{if(!closed)child.kill();resolve();},3000);child.once('close',()=>{clearTimeout(timer);resolve();});});
 provider.closeAllConnections();collector.closeAllConnections();await Promise.all([new Promise(r=>provider.close(r)),new Promise(r=>collector.close(r))]);
}
