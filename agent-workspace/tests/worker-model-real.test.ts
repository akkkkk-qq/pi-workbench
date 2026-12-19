import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolvePiCli, workerArgs } from '../src/evidence-runner.ts';

// 使用现有单运行时和临时配置，只请求本机模拟服务；不加载真实扩展或凭据。
test('real Pi worker uses native defaults, reloads settings, and honors --model', {
  skip: process.env.WORK_PI_REAL_TEST !== '1' ? '设置 WORK_PI_REAL_TEST=1 运行真实 Pi 的本地选模验证' : false,
  timeout: 90_000,
}, async () => {
  const cli = resolvePiCli();
  const root = mkdtempSync(join(tmpdir(), 'pi-native-worker-'));
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  for (const dir of [agentDir, cwd]) mkdirSync(dir);
  const requests: Array<{ model: string; reasoning_effort?: string }> = [];
  const server = createServer((req, res) => {
    let input = '';
    req.on('data', chunk => { input += chunk; });
    req.on('end', () => {
      if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
      const body = JSON.parse(input);
      requests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
        id: 'local-test', object: 'chat.completion.chunk', created: 1, model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
      res.end(chunk({ role: 'assistant', content: 'NATIVE_MODEL_OK' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    });
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
      'native-test': { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions',
        apiKey: 'local-fixture-key', models: ['default-model', 'override-model'].map(id => ({
          id, name: id, reasoning: true, input: ['text'], contextWindow: 8192, maxTokens: 128,
          compat: { supportsReasoningEffort: true },
        })) },
    } }));
    writeFileSync(join(agentDir, 'runner-model.json'), JSON.stringify({ model: 'retired/model' }));
    const configure = (model: string) => writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'native-test', defaultModel: model, defaultThinkingLevel: 'high', quietStartup: true,
    }));
    const prompt = join(root, 'prompt.txt');
    writeFileSync(prompt, 'Reply NATIVE_MODEL_OK. Do not use tools.');
    async function run(model?: string) {
      const args = workerArgs(cli, prompt, model);
      args.splice(args.length - 1, 0, '--no-skills', '--no-prompt-templates', '--tools', 'read');
      const child = spawn(process.execPath, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_AGENT_RUNNER_MODEL: 'retired/env-model' },
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => child.kill(), 25_000);
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once('error', reject); child.once('exit', resolve);
        });
        assert.equal(code, 0, stderr);
        assert.match(stdout, /NATIVE_MODEL_OK/);
      } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill(); }
    }
    configure('default-model');
    await run();
    await run('native-test/override-model');
    configure('override-model');
    await run();
    assert.deepEqual(requests.map(request => request.model), ['default-model', 'override-model', 'override-model']);
    assert.ok(requests.every(request => request.reasoning_effort === 'high'), JSON.stringify(requests.map(r => r.reasoning_effort)));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
