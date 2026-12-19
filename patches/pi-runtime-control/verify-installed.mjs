import {spawn} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, '../..');
const value = name => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
};
const scratch = mkdtempSync(join(tmpdir(), 'work-pi-handshake-'));
const probe = join(scratch, 'probe.mjs');
writeFileSync(probe, `export default function () {
  const value = globalThis[Symbol.for('work-pi.task-control.core.v1')];
  process.stderr.write('[work-pi-handshake] ' + JSON.stringify(value ?? null) + '\\n');
}\n`);
// The live runtime is the default; the overrides let the same probe check recovered copies.
const cli = resolve(value('cli') ?? resolve(workspace, 'runtimes/pi-0.85.1/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'));
const bridge = resolve(value('bridge') ?? resolve(workspace, '.pi-agent-joye/npm/node_modules/@llblab/pi-telegram/index.ts'));
const child = spawn(process.execPath, [cli, '--mode', 'rpc', '--no-session', '--no-extensions', '--extension', bridge, '--extension', probe], {
  cwd: workspace,
  env: {...process.env, PI_CODING_AGENT_DIR: scratch, PI_AGENT_WORKSPACE_ROLE: 'interactive'},
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});
let stderr = '', stdout = '';
child.stderr.on('data', chunk => { stderr += chunk.toString(); });
child.stdout.on('data', chunk => { stdout += chunk.toString(); });
const completed = await new Promise(resolveDone => {
  const timeout = setTimeout(() => { child.kill(); resolveDone({timeout: true}); }, 15000);
  child.on('exit', (code, signal) => { clearTimeout(timeout); resolveDone({code, signal}); });
  setTimeout(() => child.stdin.end(), 1000);
});
const match = stderr.match(/\[work-pi-handshake\] ([^\r\n]+)/);
const flags = match ? JSON.parse(match[1]) : null;
const ok = flags?.session === true && flags?.agent === true && flags?.loop === true && flags?.bridge === true;
console.log(JSON.stringify({ok, flags, cli, bridge, process: completed, stderrTail: ok ? undefined : stderr.slice(-2000), stdoutTail: ok ? undefined : stdout.slice(-1000)}, null, 2));
if (!ok) process.exitCode = 1;
