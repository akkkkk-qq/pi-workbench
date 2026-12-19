// 真实 Pi 生命周期和原生压缩；仅模型流使用本地模拟服务，所有状态位于临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('真实主 Pi 完成响应后自动压缩一次，并能继续下一轮', { timeout: 45000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-budget-real-'));
  const agent = join(root, 'agent'), sessions = join(root, 'sessions');
  mkdirSync(agent); mkdirSync(sessions);
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta, finish_reason = null, extra = {}) => `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`;
      res.write(chunk({ role: 'assistant', content: requests === 3 ? 'Summary: fixture task remains pending; no new authorization.' : 'FIXTURE_OK' }));
      res.write(chunk({}, 'stop', { usage: { prompt_tokens: requests === 2 ? 120000 : 100, completion_tokens: 10, total_tokens: requests === 2 ? 120010 : 110 } }));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'fixture', contextWindow: 1000000, maxTokens: 2048, reasoning: false, input: ['text'] }] } } }));
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 128 } }));
  writeFileSync(join(agent, 'context-budget.json'), JSON.stringify({ enabled: true, triggerTokens: 96000 }));
  const workspace = resolve('.');
  const runtime = execFileSync('powershell.exe', ['-NoProfile', '-Command', `. '${workspace}/resolve-pi-runtime.ps1'; (Get-PiRuntimeDir '${workspace}').FullName`], { encoding: 'utf8' }).trim();
  const child = spawn(process.execPath, [join(runtime, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'), '--mode', 'rpc', '--no-extensions', '-e', resolve('.pi-agent-joye/extensions/context-budget.ts'), '--no-skills', '--no-prompt-templates', '--no-tools', '--session-dir', sessions, '--provider', 'fixture', '--model', 'fixture'], { cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_AGENT_WORKSPACE_ROLE: 'main', PI_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.on('data', x => output += x);
  child.stderr.on('data', x => errors += x);
  const wait = async (predicate) => {
    const end = Date.now() + 20000;
    while (!predicate()) {
      assert.equal(child.exitCode, null, errors);
      if (Date.now() > end) throw new Error(`Pi timeout; requests=${requests}; ${errors.slice(-500)}; ${output.slice(-500)}`);
      await new Promise(r => setTimeout(r, 30));
    }
  };
  try {
    child.stdin.write(JSON.stringify({ id: 'one', type: 'prompt', message: 'Controlled fixture. '.repeat(2000) }) + '\n');
    await wait(() => output.includes('agent_settled'));
    child.stdin.write(JSON.stringify({ id: 'grow', type: 'prompt', message: 'Second controlled turn. '.repeat(2000) }) + '\n');
    const status = join(agent, 'tmp/context-budget-status.json');
    await wait(() => existsSync(status) && JSON.parse(readFileSync(status)).action === 'compact-done');
    const file = join(sessions, readdirSync(sessions).find(x => x.endsWith('.jsonl')));
    const entries = () => readFileSync(file, 'utf8').trim().split('\n').map(x => JSON.parse(x));
    assert.equal(entries().filter(x => x.type === 'compaction').length, 1);
    assert.ok(entries().some(x => x.type === 'message' && x.message.role === 'user'));
    child.stdin.write(JSON.stringify({ id: 'two', type: 'prompt', message: 'Continue fixture; reply FIXTURE_OK.' }) + '\n');
    await wait(() => entries().filter(x => x.type === 'message' && x.message.role === 'assistant').length === 3);
    assert.equal(requests, 4, '两轮、摘要、下一轮各调用一次');
    assert.equal(entries().filter(x => x.type === 'compaction').length, 1);
  } finally {
    child.kill();
    await new Promise(r => child.exitCode !== null ? r() : child.once('exit', r));
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});
