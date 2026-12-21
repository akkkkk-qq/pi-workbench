// 自包含 Pi 1.4.0 + @llblab/pi-telegram 0.45.0 补丁安装与校验脚本。
// 不再依赖旧 ../pi-runtime-control/manifest.json；支持多基线（原始 v0 与已装 v1）幂等升级，
// --verify 仅校验最终 after 哈希，出现漂移时以非零退出码报告具体差异文件。

import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { patchText } from './patch.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const arg = name => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const bridgeOnly = process.argv.includes('--bridge-only');
const verifyOnly = process.argv.includes('--verify');

if (!arg('bridge-root')) throw Error('Explicit --bridge-root required');
if (!bridgeOnly && !arg('pi-root')) throw Error('Explicit --pi-root and --bridge-root required (or pass --bridge-only)');

const bridge = resolve(arg('bridge-root'));
const pi = arg('pi-root') ? resolve(arg('pi-root')) : undefined;

const files = {
  bridgeEntry: join(bridge, 'index.ts'),
  bridgeBindings: join(bridge, 'lib/bindings.ts'),
  bridgeExtension: join(bridge, 'lib/extension.ts'),
  bridgeQueue: join(bridge, 'lib/queue.ts'),
  bridgePrompts: join(bridge, 'lib/prompts.ts'),
};

if (!bridgeOnly) {
  const require = createRequire(join(pi, 'package.json'));
  const agent = dirname(require.resolve('@earendil-works/pi-agent-core/package.json'));
  if (JSON.parse(readFileSync(join(pi, 'package.json'), 'utf8')).version !== '1.4.0') {
    throw Error('Expected Pi 1.4.0');
  }
  if (JSON.parse(readFileSync(join(agent, 'package.json'), 'utf8')).version !== '1.4.0') {
    throw Error('Expected pi-agent-core 1.4.0');
  }
  Object.assign(files, {
    session: join(pi, 'dist/core/agent-session.js'),
    agent: join(agent, 'dist/agent.js'),
    loop: join(agent, 'dist/agent-loop.js'),
    bundle: join(pi, 'dist/bundle/chunks/chunk-MM3LKT73.js'),
  });
}

if (JSON.parse(readFileSync(join(bridge, 'package.json'), 'utf8')).version !== '0.45.0') {
  throw Error('Expected bridge 0.45.0');
}

const hash = data => createHash('sha256').update(data).digest('hex');
const isKnownBefore = (entry, observed) =>
  Array.isArray(entry.before) ? entry.before.includes(observed) : observed === entry.before;

const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'));
const before = {};
const observedHashes = {};

for (const [kind, path] of Object.entries(files)) {
  before[kind] = readFileSync(path);
  observedHashes[kind] = hash(before[kind]);
}

// --verify 只核对最终 after 哈希，遇到未打补丁或被覆盖的文件直接报告差异并以 1 退出。
if (verifyOnly) {
  const mismatched = Object.keys(files).filter(kind => observedHashes[kind] !== manifest[kind].after);
  const ok = mismatched.length === 0;
  console.log(JSON.stringify({ ok, bridgeOnly, ...(pi ? { pi } : {}), bridge, ...(ok ? {} : { mismatched }) }));
  process.exit(ok ? 0 : 1);
}

if (Object.keys(files).every(kind => observedHashes[kind] === manifest[kind].after)) {
  console.log(JSON.stringify({ alreadyInstalled: true, bridgeOnly, ...(pi ? { pi } : {}), bridge }));
  process.exit(0);
}

const staged = {};
for (const [kind, path] of Object.entries(files)) {
  const observed = observedHashes[kind];
  if (observed === manifest[kind].after) {
    staged[kind] = before[kind];
  } else if (isKnownBefore(manifest[kind], observed)) {
    staged[kind] = Buffer.from(patchText(kind, before[kind].toString('utf8')));
  } else {
    throw Error(`Unknown bytes (${kind}): ${path} (${observed})`);
  }
  if (hash(staged[kind]) !== manifest[kind].after) {
    throw Error(`Unexpected patched hash: ${kind}`);
  }
}

if (!arg('backup-root')) throw Error('Explicit --backup-root required to install');
const backup = join(resolve(arg('backup-root')), randomUUID());
mkdirSync(backup, { recursive: true });
const backupFileName = (kind, path) => `${kind}${path.endsWith('.ts') ? '.ts' : '.js'}`;
for (const [kind, bytes] of Object.entries(before)) {
  writeFileSync(join(backup, backupFileName(kind, files[kind])), bytes);
}
writeFileSync(
  join(backup, 'receipt.json'),
  JSON.stringify({ bridgeOnly, ...(pi ? { pi } : {}), bridge, files, hashes: observedHashes }, null, 2),
);

try {
  for (const [kind, path] of Object.entries(files)) writeFileSync(path, staged[kind]);
  for (const [kind, path] of Object.entries(files)) {
    if (hash(readFileSync(path)) !== manifest[kind].after) throw Error(`Install failed: ${kind}`);
  }
} catch (error) {
  // 任一文件落盘或二次哈希失败时，全量回滚到安装前备份。
  for (const [kind, path] of Object.entries(files)) {
    copyFileSync(join(backup, backupFileName(kind, path)), path);
  }
  throw error;
}
console.log(JSON.stringify({ installed: true, bridgeOnly, ...(pi ? { pi } : {}), bridge, backup }));
