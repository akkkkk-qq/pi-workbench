// Installs the trusted runtime control patch into the live single Pi runtime and bridge.
//
// The six fixed before/after hashes in `manifest.json` are the activation contract: unknown or
// missing bytes are always refused. A *recognized mixed* live state (some files baseline, some
// already patched) is no longer treated as a foreign installation: it is the exact state left by
// an interrupted install or by a runtime reinstall that restored only the Pi core files, and it is
// recovered by patching the baseline files and keeping the already patched ones byte-identical.
//
// Every install backs up the *observed* state of all six files (not a supposed baseline), records
// the per-file hashes in `receipt.json`, and `--rollback` restores exactly those bytes.
import {createHash, randomUUID} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import manifest from './manifest.json' with {type: 'json'};
import {patchText} from './patch.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, '../..');
const value = name => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
};
// The live paths are the default; the overrides exist so the same code path can be rehearsed
// against an isolated copy without touching production.
const roots = {
  pi: resolve(value('pi-root') ?? resolve(workspace, 'runtimes/pi-0.85.1/node_modules/@earendil-works/pi-coding-agent')),
  bridge: resolve(value('bridge-root') ?? resolve(workspace, '.pi-agent-joye/npm/node_modules/@llblab/pi-telegram')),
};
const backupRoot = resolve(value('backup-root') ?? resolve(workspace, '.runtime/pi-runtime-control-backup'));
const files = Object.entries(manifest.files).map(([name, hashes]) => {
  const [kind, ...rest] = name.split('/');
  return {name, path: join(roots[kind], ...rest), hashes};
});
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const fileState = ({path, hashes}) => !existsSync(path) ? 'missing'
  : sha256(path) === hashes.after ? 'patched'
    : sha256(path) === hashes.before ? 'baseline' : 'mismatch';
const state = () => Object.fromEntries(files.map(file => [file.name, fileState(file)]));
const receiptPath = backup => join(resolve(backup), 'receipt.json');

/**
 * Removes this run's staging directory and sweeps stages abandoned by interrupted runs.
 *
 * A stage holds only the six files this run already copied or rejected, so it carries no evidence
 * the backup directory does not; leaving one behind leaked a directory per run. This has to run on
 * every exit path, including the early exits, because an exited run is exactly how an orphan forms.
 */
function sweepStages(current) {
  for (const directory of [current, ...abandonedStages(current)]) {
    if (!directory) continue;
    // Only this script writes this prefix; a live concurrent install cannot be told apart, so an
    // unreadable or in-use directory is skipped rather than guessed at.
    try { rmSync(directory, {recursive: true, force: true}); } catch { /* Leave it for the next run. */ }
  }
}
function abandonedStages(current) {
  try {
    const tempRoot = resolve(workspace, 'tmp');
    if (!existsSync(tempRoot)) return [];
    return readdirSync(tempRoot)
      .filter(entry => entry.startsWith('pi-runtime-control-install-'))
      .map(entry => join(tempRoot, entry))
      .filter(directory => directory !== current);
  } catch { return []; }
}

if (process.argv.includes('--verify')) {
  const report = state();
  console.log(JSON.stringify(report, null, 2));
  // This mode creates no stage of its own, but it is the entry point a rehearsal usually runs
  // first, so it is also the natural place to clear what earlier interrupted runs left.
  sweepStages(null);
  process.exit(Object.values(report).every(value => value === 'patched') ? 0 : 1);
}

if (process.argv.includes('--rollback')) {
  const backup = value('rollback');
  if (!backup || !resolve(backup).startsWith(backupRoot + sep))
    throw Error(`rollback requires a specific backup directory under ${backupRoot}`);
  // Backups written before the mixed-state support carried only baseline bytes and no per-file
  // hash record; those restore `before` exactly as they always did.
  const receipt = existsSync(receiptPath(backup)) ? JSON.parse(readFileSync(receiptPath(backup), 'utf8')) : undefined;
  for (const {name, path, hashes} of files) {
    const source = join(resolve(backup), ...name.split('/'));
    const recorded = receipt?.hashes?.[name] ?? hashes.before;
    if (!existsSync(source) || sha256(source) !== recorded) throw Error(`invalid rollback backup: ${name}`);
    if (!existsSync(path) || ![hashes.before, hashes.after].includes(sha256(path))) throw Error(`foreign live edit: ${name}`);
  }
  for (const {name, path} of files) cpSync(join(resolve(backup), ...name.split('/')), path);
  console.log(JSON.stringify({rolledBack: true, backup, state: state()}, null, 2));
  sweepStages(null);
  process.exit(0);
}

const before = state();
if (Object.values(before).every(value => value === 'patched')) {
  console.log(JSON.stringify({alreadyInstalled: true, state: before}, null, 2));
  // Nothing to install, but an earlier interrupted run may still have left a stage behind.
  sweepStages(null);
  process.exit(0);
}
if (!Object.values(before).every(value => value === 'baseline' || value === 'patched'))
  throw Error(`live installation does not match the pinned baseline or patched hashes: ${JSON.stringify(before)}`);
const mode = Object.values(before).every(value => value === 'baseline') ? 'baseline-install' : 'mixed-recovery';

/**
 * Stages the six patched files from whatever the live roots currently hold: an already patched
 * file is copied byte-identically, a baseline file is patched with the shared anchor-verified
 * edits. Nothing is written to the live tree before every staged file matches its `after` hash.
 */
const stage = resolve(workspace, 'tmp', `pi-runtime-control-install-${randomUUID()}`);
for (const {name, path, hashes} of files) {
  const destination = join(stage, ...name.split('/'));
  mkdirSync(dirname(destination), {recursive: true});
  const current = sha256(path);
  if (current === hashes.after) { cpSync(path, destination); continue; }
  if (current !== hashes.before) throw Error(`live installation has an unknown hash: ${name}`);
  writeFileSync(destination, patchText(name, readFileSync(path, 'utf8')));
}
for (const {name, hashes} of files) {
  if (sha256(join(stage, ...name.split('/'))) !== hashes.after) throw Error(`staged hash mismatch: ${name}`);
}

const backup = resolve(backupRoot, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`);
const recordedHashes = {};
for (const {name, path} of files) {
  const destination = join(backup, ...name.split('/'));
  mkdirSync(dirname(destination), {recursive: true});
  cpSync(path, destination);
  recordedHashes[name] = sha256(path);
}
for (const {name} of files) if (sha256(join(backup, ...name.split('/'))) !== recordedHashes[name])
  throw Error(`backup verification failed: ${name}`);
writeFileSync(receiptPath(backup), JSON.stringify({patchId: manifest.patchId, createdAt: new Date().toISOString(),
  mode, state: before, hashes: recordedHashes}, null, 2));

try {
  for (const {name, path} of files) cpSync(join(stage, ...name.split('/')), path);
  const after = state();
  if (!Object.values(after).every(value => value === 'patched')) throw Error(`installation verification failed: ${JSON.stringify(after)}`);
  process.stderr.write('install: six files updated; a running Pi keeps the code it already loaded until that session restarts\n');
  console.log(JSON.stringify({installed: true, mode, backup, state: after}, null, 2));
} catch (error) {
  for (const {name, path} of files) cpSync(join(backup, ...name.split('/')), path);
  throw error;
} finally {
  // A cleanup failure must not mask the install result that was just reported.
  try {
    sweepStages(stage);
  } catch (error) {
    process.stderr.write(`install: staged files left at ${stage}: ${error?.message ?? error}\n`);
  }
}
