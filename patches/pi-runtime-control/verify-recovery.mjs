// Isolated rehearsal for the mixed-state recovery path of `install.mjs`.
//
// Reproduces the recognized half-installed state (Pi core at baseline, bridge already patched) in
// throwaway copies, then checks, in order: recovery install, four-flag handshake on the recovered
// bytes, idempotency, rollback to the *observed* pre-install state, the plain baseline path with a
// legacy (hash-less) backup, and refusal of an unknown hash without touching anything else.
// Production files are only ever read.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import manifest from './manifest.json' with {type: 'json'};

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, '../..');
const livePi = resolve(workspace, 'runtimes/pi-0.85.1/node_modules/@earendil-works/pi-coding-agent');
const liveBridge = resolve(workspace, '.pi-agent-joye/npm/node_modules/@llblab/pi-telegram');
const install = resolve(here, 'install.mjs');
const probe = resolve(here, 'verify-installed.mjs');
const harness = resolve(here, 'bridge-harness.ts');
const names = Object.keys(manifest.files);
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

/** Writes the six managed files into `root/{pi,bridge}` from the given source roots. */
function layOut(root, sources) {
  for (const name of names) {
    const [kind, ...rest] = name.split('/');
    const destination = join(root, ...name.split('/'));
    mkdirSync(dirname(destination), {recursive: true});
    cpSync(join(sources[kind], ...rest), destination);
  }
}
const stateOf = root => Object.fromEntries(names.map(name => {
  const path = join(root, ...name.split('/'));
  if (!existsSync(path)) return [name, 'missing'];
  const got = hash(path);
  return [name, got === manifest.files[name].before ? 'baseline' : got === manifest.files[name].after ? 'patched' : 'mismatch'];
}));
const rootArgs = root => ['--pi-root', join(root, 'pi'), '--bridge-root', join(root, 'bridge')];
function run(args, expect = 0) {
  const result = spawnSync(process.execPath, [install, ...args], {encoding: 'utf8'});
  assert.equal(result.status, expect, `${result.stdout}\n${result.stderr}`);
  return result;
}

const root = mkdtempSync(resolve(workspace, 'tmp/runtime-control-recovery-'));
const backupRoot = join(root, 'backups');
const expectedMixed = Object.fromEntries(names.map(name => [name, name.startsWith('pi/') ? 'baseline' : 'patched']));

// A verified all-baseline snapshot supplies pristine Pi core bytes; the live bridge files are the
// already patched Telegram fixes. Together they are exactly the recognized half-installed mix,
// reproduced deterministically instead of read from the live Pi core (which is patched already).
const baselineRoot = resolve(workspace, '.runtime/pi-runtime-control-backup');
const isBaseline = path => names.every(name => existsSync(join(path, ...name.split('/'))) &&
  hash(join(path, ...name.split('/'))) === manifest.files[name].before);
const baselineSource = existsSync(baselineRoot)
  ? readdirSync(baselineRoot).sort().reverse().map(name => join(baselineRoot, name)).find(isBaseline)
  : undefined;
assert.ok(baselineSource, 'a verified all-baseline backup is required to rehearse the recovery path');
for (const name of names.filter(name => name.startsWith('bridge/'))) {
  assert.equal(hash(join(liveBridge, ...name.split('/').slice(1))), manifest.files[name].after,
    `${name}: the live bridge must keep its existing patch`);
}

// A) The recognized mix: Pi core at baseline, bridge patched.
const mixed = join(root, 'mixed');
layOut(mixed, {pi: join(baselineSource, 'pi'), bridge: liveBridge});
assert.deepEqual(stateOf(mixed), expectedMixed, 'the mix under test must be core=baseline, bridge=patched');

// B) Recovery install patches the baseline files and keeps the already patched ones byte-identical.
const beforeHashes = Object.fromEntries(names.map(name => [name, hash(join(mixed, ...name.split('/')))]));
const recovered = JSON.parse(run([...rootArgs(mixed), '--backup-root', backupRoot]).stdout);
assert.equal(recovered.installed, true);
assert.equal(recovered.mode, 'mixed-recovery');
assert.ok(Object.values(recovered.state).every(value => value === 'patched'));
const receipt = readJson(join(recovered.backup, 'receipt.json'));
assert.equal(receipt.mode, 'mixed-recovery');
assert.deepEqual(receipt.state, expectedMixed);
for (const name of names) {
  assert.equal(receipt.hashes[name], beforeHashes[name], `${name}: the receipt must record what was really there`);
  assert.equal(hash(join(recovered.backup, ...name.split('/'))), beforeHashes[name], `${name}: backup bytes`);
  assert.equal(hash(join(mixed, ...name.split('/'))), manifest.files[name].after, `${name}: recovered bytes`);
}

// C) The recovered bytes must satisfy the same four-flag handshake the production probe checks,
//    executed against a complete isolated copy (bundle + bridge + core).
const full = join(root, 'full');
cpSync(livePi, join(full, 'pi'), {recursive: true});
cpSync(liveBridge, join(full, 'bridge'), {recursive: true});
for (const name of names) cpSync(join(mixed, ...name.split('/')), join(full, ...name.split('/')));
const version = spawnSync(process.execPath, [join(full, 'pi/dist/bundle/cli.js'), '--version'], {encoding: 'utf8'});
assert.equal(version.status, 0, `patched bundle failed to start: ${version.stderr}`);
const handshake = spawnSync(process.execPath, [probe, '--cli', join(full, 'pi/dist/bundle/cli.js'),
  '--bridge', join(full, 'bridge/index.ts')], {encoding: 'utf8'});
assert.equal(handshake.status, 0, handshake.stdout + handshake.stderr);
const handshakeReport = JSON.parse(handshake.stdout);
assert.deepEqual(handshakeReport.flags, {session: true, agent: true, loop: true, bridge: true},
  'recovered bytes must complete the four-layer handshake');

// The recovered core must also still enforce the control semantics, not merely flip flags.
const core = await import(`${pathToFileURL(join(full, 'pi/node_modules/@earendil-works/pi-agent-core/dist/agent.js')).href}?v=${Date.now()}`);
let streamed = false;
const agent = new core.Agent({streamFn: () => { streamed = true; throw Error('invalid control reached model'); }});
const rejected = {role: 'user', content: [{type: 'text', text: 'stale'}], timestamp: Date.now()};
Object.defineProperty(rejected, Symbol.for('work-pi.task-control.message.v1'), {value: {check: () => false}});
await agent.prompt([rejected]);
assert.equal(streamed, false, 'stale control input must be rejected before model execution');
agent.steer(rejected);
const normal = {role: 'user', content: [{type: 'text', text: 'real user'}], timestamp: Date.now()};
agent.steer(normal);
assert.deepEqual(agent.steeringQueue.drain(), [normal], 'a stale queue head must not strand later user input');

// D) A second run is a no-op and a verified state.
assert.equal(JSON.parse(run([...rootArgs(mixed), '--backup-root', backupRoot]).stdout).alreadyInstalled, true);
run([...rootArgs(mixed), '--backup-root', backupRoot, '--verify']);

// E) Rollback restores exactly the observed pre-install state (mixed, not a supposed baseline).
run([...rootArgs(mixed), '--backup-root', backupRoot, '--rollback', recovered.backup]);
assert.deepEqual(stateOf(mixed), expectedMixed, 'rollback must restore the mixed state, not a baseline snapshot');
for (const name of names) assert.equal(hash(join(mixed, ...name.split('/'))), beforeHashes[name]);

// F) The plain (all-baseline) install path still works and a legacy backup without a per-file
//    hash record restores baseline bytes.
const plain = join(root, 'plain');
layOut(plain, {pi: join(baselineSource, 'pi'), bridge: join(baselineSource, 'bridge')});
assert.ok(Object.values(stateOf(plain)).every(value => value === 'baseline'));
const plainInstall = JSON.parse(run([...rootArgs(plain), '--backup-root', backupRoot]).stdout);
assert.equal(plainInstall.mode, 'baseline-install');
assert.ok(Object.values(plainInstall.state).every(value => value === 'patched'));
const legacyReceipt = readJson(join(plainInstall.backup, 'receipt.json'));
delete legacyReceipt.hashes;
writeFileSync(join(plainInstall.backup, 'receipt.json'), JSON.stringify(legacyReceipt, null, 2));
run([...rootArgs(plain), '--backup-root', backupRoot, '--rollback', plainInstall.backup]);
assert.ok(Object.values(stateOf(plain)).every(value => value === 'baseline'), 'a legacy backup restores baseline bytes');

// G) An unknown hash is refused before any write, and nothing else is touched.
writeFileSync(join(mixed, 'pi/dist/core/agent-session.js'), 'foreign bytes\n');
const foreign = Object.fromEntries(names.map(name => [name, hash(join(mixed, ...name.split('/')))]));
run([...rootArgs(mixed), '--backup-root', backupRoot], 1);
for (const name of names) assert.equal(hash(join(mixed, ...name.split('/'))), foreign[name], `${name}: a refused install must not write`);

// H) The bridge boundary expectations still hold in the recovered bridge file.
const bridgeText = readFileSync(join(full, 'bridge/lib/bindings.ts'), 'utf8');
for (const evidence of ['internal(ctx)) return', 'previewRuntime.invalidate()', 'isInternalMessage?.(message)', 'bridge: true'])
  assert.ok(bridgeText.includes(evidence), `bridge boundary missing: ${evidence}`);
// The harness resolves the bridge's imports by walking up from the file; the junction gives it the
// already installed agent-workspace dependencies. It is removed again right after the run: a
// junction left inside a directory somebody later deletes recursively would delete its target.
const junction = join(root, 'node_modules');
symlinkSync(resolve(workspace, 'agent-workspace/node_modules'), junction, 'junction');
let bridgeRun;
try {
  bridgeRun = spawnSync(process.execPath, ['--import', 'tsx', harness, join(full, 'bridge/lib/bindings.ts')],
    {cwd: resolve(workspace, 'agent-workspace'), encoding: 'utf8'});
} finally {
  spawnSync('cmd', ['/c', 'rmdir', junction], {windowsHide: true});
  assert.equal(existsSync(junction), false, 'the rehearsal junction must be removed');
  assert.ok(existsSync(join(workspace, 'agent-workspace/node_modules')), 'the junction target must survive');
}
assert.equal(bridgeRun.status, 0, `${bridgeRun.stdout}\n${bridgeRun.stderr}`);

console.log(JSON.stringify({ok: true, root,
  checks: ['production mix reproduced', 'mixed recovery install', 'handshake on recovered bytes',
    'core pre-model rejection', 'idempotent re-run', 'rollback restores observed mix',
    'plain baseline install', 'legacy hash-less rollback', 'unknown hash refused without writes',
    'junction removed safely', 'bridge boundary silence'], handshake: handshakeReport.flags, bridge: JSON.parse(bridgeRun.stdout.trim())}, null, 2));
