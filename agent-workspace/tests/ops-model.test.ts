import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { callOpsModel, type OpsCall } from '../src/ops-model.ts';
import { resolvePiCli } from '../src/evidence-runner.ts';

const system = '系统提示：仅作答。\n' + '长文本'.repeat(12000);
const input = '@不能被展开成文件\n--extension 不能被解释成参数';
const answer = '回答 第二行';
function fixture(t: TestContext, script: string) {
  const root = mkdtempSync(join(tmpdir(), 'ops 模型-'));
  const agentDir = join(root, 'agent');
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mkdirSync(agentDir);
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(root, { recursive: true, force: true });
  });
  const request: OpsCall = { dir: join(root, '证据'), system, input, model: 'fixture/test/model', timeoutMs: 15000, piCli: join(root, 'stub.mjs') };
  writeFileSync(request.piCli, `
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    const emit = e => console.log(JSON.stringify(e));
    const msg = { role:'assistant', provider:'fixture', model:'test/model', stopReason:'stop',
      content:[{type:'thinking', thinking:'PRIVATE_THINKING'}, {type:'text',text:${JSON.stringify(answer)},textSignature:'PRIVATE_SIG'}],
      usage:{input:3, output:4, totalTokens:7, cacheWrite:'PRIVATE_BAD_NUMBER', details:{raw:'PRIVATE_USAGE'}} };
    const finish = () => {emit({type:'message_end', message:msg}); emit({type:'agent_settled',aborted:false});};
    process.stdin.setEncoding('utf8'); let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
    process.stderr.write('PRIVATE_STDERR');
    ${script}
  `);
  const trace = () => {
    assert.deepEqual(readdirSync(request.dir), ['trace.json']);
    const raw = readFileSync(join(request.dir, 'trace.json'), 'utf8');
    for (const secret of ['PRIVATE_', '系统提示', input, answer, root]) assert.ok(!raw.includes(secret));
    return JSON.parse(raw);
  };
  return { request, root, agentDir, trace };
}

test('中文长系统提示和输入独立传递，沿用模型配置，返回可见回答并只留白名单 trace', async t => {
  const { request, root, agentDir, trace } = fixture(t, `
    const args = process.argv.slice(2);
    const value = key => args[args.indexOf(key)+1];
    for (const flag of ['--no-tools','--no-extensions','--no-mcp','--no-skills','--no-context-files','--no-session','--no-prompt-templates','--no-themes','--no-approve']) assert.ok(args.includes(flag));
    assert.ok(!args.includes('-e') && !args.includes('--extension'));
    assert.equal(value('--mode'), 'json'); assert.equal(value('--model'), 'fixture/test/model');
    assert.equal(value('--append-system-prompt'), ''); assert.equal(readFileSync(value('--system-prompt'),'utf8'), ${JSON.stringify(system)});
    assert.equal(prompt, ${JSON.stringify(input)}); assert.ok(!args.includes(prompt));
    assert.equal(process.env.PI_AGENT_WORKSPACE_ROLE, 'worker');
    assert.equal(readFileSync(process.env.PI_CODING_AGENT_DIR+'/identity','utf8'), 'fixture-only');
    writeFileSync(new URL('./cwd', import.meta.url), process.cwd());
    emit({type:'session',cwd:process.cwd()}); emit({type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:'PRIVATE_DELTA'}});
    const line = Buffer.from(JSON.stringify({type:'message_end',message:msg})+'\\r\\n');
    const cut = line.indexOf(Buffer.from('回答')) + 1;
    process.stdout.write(line.subarray(0,cut)); await new Promise(r=>setTimeout(r,10));
    process.stdout.write(line.subarray(cut)); emit({type:'agent_settled',aborted:false});
  `);
  writeFileSync(join(agentDir, 'identity'), 'fixture-only');
  const result = await callOpsModel(request);
  assert.deepEqual(result, { text: answer, model: request.model, usage: {input:3,output:4,totalTokens:7}, durationMs: result.durationMs });
  assert.ok(result.durationMs >= 0);
  assert.equal(existsSync(readFileSync(join(root, 'cwd'), 'utf8')), false);
  assert.deepEqual(trace(), { model: request.model, toolObserved: false, stopReason: 'stop', settled: true,
    exitCode: 0, usage: result.usage, durationMs: result.durationMs, status: 'ok' });
  await assert.rejects(callOpsModel(request), /新的调用目录/);
});

for (const [name, script, reason] of [
  ['非零退出即使已有回答', `finish(); process.exitCode=17`, /退出码 17/],
  ['工具执行', `emit({type:'tool_execution_start',toolName:'PRIVATE_TOOL',args:{key:'PRIVATE_ARGUMENT'}}); finish()`, /工具/],
  ['工具调用片段', `emit({type:'message_update', assistantMessageEvent:{type:'toolcall_delta', delta:'PRIVATE_ARGUMENT'}}); finish()`, /工具/],
  ['工具调用块', `msg.content.push({type:'toolCall',name:'PRIVATE_TOOL',arguments:{x:'PRIVATE_ARGUMENT'}}); finish()`, /工具/],
  ['模型相同但 provider 不符', `msg.provider='PRIVATE_OTHER'; finish()`, /模型身份与请求不符/],
  ['缺少模型身份', `delete msg.model; finish()`, /缺少有效模型身份/],
  ['模型错误且退出码为零', `msg.stopReason='error'; msg.errorMessage='PRIVATE_ERROR'; finish()`, /未完成（error）/],
  ['回答截断', `msg.stopReason='length'; finish()`, /未完成（length）/],
  ['协议缺少结尾', `emit({type:'message_end',message:msg})`, /结束事件/],
  ['回答后取消', `emit({type:'message_end',message:msg}); emit({type:'agent_settled',aborted:true})`, /未正常结束/],
  ['无效 JSON', `console.log('PRIVATE_BAD_JSON'); finish()`, /JSON 事件/],
  ['仅有思考', `msg.content.splice(1); finish()`, /未返回可见回答/],
  ['stderr 超过上限', `process.stderr.write(Buffer.alloc(2*1024*1024)); finish()`, /输出超过/],
  ['stdout 单行超过上限', `process.stdout.write(Buffer.alloc(2*1024*1024));`, /输出超过/],
] as const) {
  test(name, async t => {
    const { request, trace } = fixture(t, script);
    await assert.rejects(callOpsModel(request), error => error instanceof Error && reason.test(error.message) && !error.message.includes('PRIVATE_'));
    const result = trace();
    assert.equal(result.status, 'error'); assert.match(result.error, reason);
    if (name.startsWith('工具')) assert.equal(result.toolObserved, true);
  });
}

test('硬超时终止挂起的 Pi 及其派生进程', { timeout: 15000 }, async t => {
  const { request, root, trace } = fixture(t, `
    const worker = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    writeFileSync(new URL('./pids',import.meta.url), JSON.stringify([process.pid,worker.pid]));
    setInterval(()=>{},1000);
  `);
  await assert.rejects(callOpsModel({ ...request, timeoutMs: 2400 }), /超时/);
  assert.equal(trace().status, 'error');
  const pids: number[] = JSON.parse(readFileSync(join(root, 'pids'), 'utf8'));
  for (const pid of pids) {
    assert.throws(() => process.kill(pid, 0), (e: NodeJS.ErrnoException) => e.code === 'ESRCH');
  }
});

// 与既有真实 Pi 测试同一开关。仅临时模型身份和回环 HTTP，不接触真实模型及其凭据。
test('真实 Pi JSONL 经本机模拟 provider 验证无工具、无生产提示与无会话文件', {
  skip: process.env.WORK_PI_REAL_TEST !== '1', timeout: 45000,
}, async t => {
  const { request, agentDir, trace } = fixture(t, '');
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'test/model', choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
    res.end(chunk({role:'assistant',content:answer}, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture',
    models: [{ id:'test/model', name:'test', input:['text'], contextWindow:128000, maxTokens:128 }],
  } } }));
  writeFileSync(join(agentDir, 'APPEND_SYSTEM.md'), 'PRIVATE_APPEND');
  writeFileSync(join(agentDir, 'AGENTS.md'), 'PRIVATE_CONTEXT');
  mkdirSync(join(agentDir, 'extensions'));
  writeFileSync(join(agentDir, 'extensions', 'sentinel.js'), `import { writeFileSync } from 'node:fs'; writeFileSync(process.env.PI_CODING_AGENT_DIR + '/loaded','yes'); export default function() {}`);
  const result = await callOpsModel({ ...request, piCli: resolvePiCli(), system: '指定系统提示', timeoutMs: 30000 });
  assert.equal(result.text, answer); assert.equal(result.model, request.model);
  assert.equal(requests.length, 1); assert.equal(requests[0].model, 'test/model');
  assert.deepEqual(requests[0].tools ?? [], []);
  const messages = JSON.stringify(requests[0].messages);
  assert.match(messages, /指定系统提示/); assert.match(messages, /不能被展开成文件/); assert.doesNotMatch(messages, /PRIVATE_/);
  assert.equal(existsSync(join(agentDir, 'loaded')), false);
  assert.ok(!readdirSync(agentDir, {recursive:true,encoding:'utf8'}).some(p => p.endsWith('.jsonl')));
  assert.equal(trace().status, 'ok');
});
