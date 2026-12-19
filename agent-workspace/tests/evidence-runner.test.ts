import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EvidenceRunner, resolvePiCli, workerArgs, workerCommand, workspaceRoot } from '../src/evidence-runner.ts';

/** Creates `<root>/node_modules/@earendil-works/pi-coding-agent/<entries>` with placeholder content. */
function fakePi(root: string, entries: string[] = ['dist/cli.js']): void {
  const dir = join(root, 'node_modules', '@earendil-works', 'pi-coding-agent');
  for (const entry of entries) {
    const file = join(dir, entry);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '#!/usr/bin/env node\n');
  }
}

/** Runs `body` against a throwaway workspace root (the directory holding `pi-current/` and `runtimes/`). */
async function withWorkspace(body: (dir: string) => void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pi-cli-'));
  try { body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const entryOf = (root: string, entry = join('dist', 'cli.js')) =>
  join(root, 'node_modules', '@earendil-works', 'pi-coding-agent', entry);

test('an explicit PI_CLI_PATH wins over every discovered runtime', () => withWorkspace((dir) => {
  const custom = join(dir, 'custom');
  fakePi(custom, [join('dist', 'bundle', 'cli.js')]);
  fakePi(join(dir, 'pi-current'));
  assert.equal(resolvePiCli({ PI_CLI_PATH: entryOf(custom, join('dist', 'bundle', 'cli.js')) }, [], dir),
    entryOf(custom, join('dist', 'bundle', 'cli.js')));
}));

test('a PI_CLI_PATH that is not a readable file fails instead of silently falling back', () => withWorkspace((dir) => {
  fakePi(join(dir, 'pi-current'));
  assert.throws(() => resolvePiCli({ PI_CLI_PATH: join(dir, 'missing.js') }, [], dir), /PI_CLI_PATH/);
}));

test('the runtime executing this extension is preferred over the workspace junction', () => withWorkspace((dir) => {
  const running = join(dir, 'running');
  fakePi(running, [join('dist', 'bundle', 'cli.js')]);
  fakePi(join(dir, 'pi-current'));
  const cli = entryOf(running, join('dist', 'bundle', 'cli.js'));
  assert.equal(resolvePiCli({}, ['node', cli], dir), cli);
}));

test('an unrelated argv entry is ignored and the pi-current junction is used', () => withWorkspace((dir) => {
  fakePi(join(dir, 'pi-current'), [join('dist', 'bundle', 'cli.js')]);
  assert.equal(resolvePiCli({}, ['node', join(dir, 'tsx-runner.mjs')], dir),
    entryOf(join(dir, 'pi-current'), join('dist', 'bundle', 'cli.js')));
}));

test('without pi-current the newest runtimes/pi-* install wins, numeric order included', () => withWorkspace((dir) => {
  fakePi(join(dir, 'runtimes', 'pi-0.9.1'));
  fakePi(join(dir, 'runtimes', 'pi-0.10.0'));
  fakePi(join(dir, 'runtimes', 'pi-0.9.9'));
  const cli = resolvePiCli({}, [], dir);
  assert.match(cli, /runtimes[\\/]pi-0\.10\.0[\\/]/);
  assert.ok(existsSync(cli));
}));

test('the declared bin entry is preferred inside one runtime', () => withWorkspace((dir) => {
  fakePi(join(dir, 'pi-current'), [join('dist', 'cli.js'), join('dist', 'bundle', 'cli.js')]);
  assert.match(resolvePiCli({}, [], dir), /dist[\\/]bundle[\\/]cli\.js$/);
}));

test('a runtime directory without the Pi package is not a candidate', () => withWorkspace((dir) => {
  mkdirSync(join(dir, 'runtimes', 'pi-9.9.9'), { recursive: true });
  assert.throws(() => resolvePiCli({}, [], dir), /PI_CLI_PATH/);
}));

test('the repository workspace resolves to an existing Pi CLI next to this checkout', {
  skip: process.env.WORK_PI_REAL_TEST === '1' ? false : '设置 WORK_PI_REAL_TEST=1 后核对本机安装；默认测试使用隔离运行时夹具',
}, () => {
  // Regression: the runner previously pointed at the deleted `pi-runtime/` install,
  // so delivery_goal_execute failed before launching any coder process.
  const cli = resolvePiCli({}, ['node', 'unrelated-entry.mjs']);
  assert.ok(cli.includes('@earendil-works') && cli.endsWith('cli.js'), cli);
  assert.ok(existsSync(cli), `resolved Pi CLI does not exist: ${cli}`);
  assert.ok(existsSync(workspaceRoot()));
});

test('worker argv carries an explicit model only when one is fixed', () => {
  const cli = join('C:', 'pip', 'cli.js'), prompt = join('C:', 'run', 'prompt.txt'), sessions = join('C:', 'run', 'sessions');
  assert.deepEqual(workerArgs(cli, prompt), [cli, '--print', '--no-extensions', '--no-session', '-e', 'builtin:mcp', `@${prompt}`]);
  assert.deepEqual(workerArgs(cli, prompt, 'commandcode/deepseek/deepseek-v4.1-flash'),
    [cli, '--print', '--no-extensions', '--no-session', '-e', 'builtin:mcp', '--model', 'commandcode/deepseek/deepseek-v4.1-flash', `@${prompt}`]);
  assert.deepEqual(workerArgs(cli, prompt, undefined), [cli, '--print', '--no-extensions', '--no-session', '-e', 'builtin:mcp', `@${prompt}`]);
  assert.deepEqual(workerArgs(cli, prompt, 'magpie/workbuddy/deepseek-v4.1-flash', sessions),
    [cli, '--print', '--no-extensions', '--session-dir', sessions, '-e', 'builtin:mcp', '--model', 'magpie/workbuddy/deepseek-v4.1-flash', `@${prompt}`]);
});

test('native Pi selection ignores legacy worker environment and runner-model.json', () => {
  const previous = process.env.PI_AGENT_RUNNER_MODEL;
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'runner-native-model-'));
  try {
    process.env.PI_AGENT_RUNNER_MODEL = 'commandcode/claude-sonnet-4-6';
    process.env.PI_CODING_AGENT_DIR = dir;
    writeFileSync(join(dir, 'runner-model.json'), JSON.stringify({ model: 'stale/model' }));
    assert.equal(new EvidenceRunner().model, undefined);
    assert.ok(!workerArgs('cli', 'prompt', new EvidenceRunner().model).includes('--model'));
    assert.equal(new EvidenceRunner(undefined, 'openai-codex/gpt-5.6-sol').model, 'openai-codex/gpt-5.6-sol');
    assert.equal(new EvidenceRunner({ file: 'custom', args: ['--model', 'custom/model'] }).model, undefined);
  } finally {
    if (previous === undefined) delete process.env.PI_AGENT_RUNNER_MODEL;
    else process.env.PI_AGENT_RUNNER_MODEL = previous;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('任务命令直接传递 argv，仅替换任务文件占位符', () => {
  const prompt = 'C:/任务目录/prompt.txt';
  assert.deepEqual(workerCommand(undefined,prompt,undefined,{command:'python',args:['worker.py','--prompt','{prompt_path}','literal $x']}),
    {command:'python',args:['worker.py','--prompt',prompt,'literal $x']});
  assert.deepEqual(workerCommand(undefined,prompt,undefined,{args:['cli.js','--print','@{prompt_path}']}),
    {command:process.execPath,args:['cli.js','--print','@'+prompt]});
});

test('Pi 实际加载器在关闭发现时仅加载显式 Worker 扩展与内置 MCP 入口', async () => {
  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
  const dir = mkdtempSync(join(tmpdir(), 'worker-loader-'));
  try {
    mkdirSync(join(dir, 'extensions'));
    writeFileSync(join(dir, 'extensions', 'main.ts'), 'throw new Error("不得自动加载主实例扩展");');
    const extension = join(dir, 'worker.ts');
    writeFileSync(extension, 'export default function(pi) { pi.registerCommand("worker-probe", {handler: async () => {}}); }');
    let mcpLoaded = false;
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, noExtensions: true,
      additionalExtensionPaths: ['builtin:mcp', extension],
      extensionFactories: [{ name: 'mcp', builtin: true, factory: () => { mcpLoaded = true; } }],
    });
    await loader.reload();
    assert.equal(mcpLoaded, true);
    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
