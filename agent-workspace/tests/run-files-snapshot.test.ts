import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitSourceSnapshot, gitSourceSnapshotAsync, hash } from '../src/run-files.mjs';
import { canonicalPath } from '../src/fs-paths.mjs';

function createRepo(t: TestContext, initialize = true) {
  const temp = canonicalPath(mkdtempSync(join(tmpdir(), 'run-files-snap-中文 空格-')));
  const root = join(temp, 'project');
  mkdirSync(root);
  const write = (relPath: string, content = 'fixture content') => {
    const absolute = join(root, relPath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
    return absolute;
  };
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(temp, 'absent-gitconfig'),
      GIT_CEILING_DIRECTORIES: temp,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  if (initialize) {
    git('init');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'core.autocrlf', 'false');
  }
  return { temp, root, write, git };
}

test('同步与异步快照对混合工作树状态、私有目录白名单、中文路径与同名 HEAD 文件输出完全一致', async t => {
  const f = createRepo(t);
  f.write('.gitignore', [
    '**/node_modules/',
    '**/worktrees/',
    '.pi-agent-joye/sessions/',
    '.pi-agent-joye/auth.json',
    '.pi-agent-joye/extensions/ignored.ts',
  ].join('\n') + '\n');
  // 故意放置名为 HEAD 的普通文件，验证合并后的 rev-parse `--` 不会将其与引用混淆。
  f.write('HEAD', 'literal file named HEAD');
  f.write('src/a.ts', 'export const a = 1;');
  f.write('src/nested/deep/b.ts', 'export const b = 1;');
  f.write('src/nested/deep/c.ts', 'export const c = 1;');
  f.write('src/deleted-dir/d1.ts', 'will be deleted 1');
  f.write('src/deleted-dir/sub/d2.ts', 'will be deleted 2');
  f.write('scripts/run.sh', '#!/bin/sh\necho hi\n');
  f.write('.pi-agent-joye/extensions/notion.ts', 'export const notion = 1;');
  f.write('.pi-agent-joye/README-source.md', 'tracked doc');
  f.git('add', '.');
  f.git('commit', '-m', 'initial baseline');

  // 执行位变化：Windows 依赖索引 mode，Unix 依赖文件权限位。
  f.git('config', 'core.filemode', 'false');
  f.git('update-index', '--chmod=+x', 'scripts/run.sh');
  if (process.platform !== 'win32') chmodSync(join(f.root, 'scripts/run.sh'), 0o755);

  // 修改、删除整目录、新增含中文/空格的未跟踪文件、以及私有目录准入/排除项。
  f.write('src/a.ts', 'export const a = 2;');
  rmSync(join(f.root, 'src/deleted-dir'), { recursive: true });
  f.write('docs/中文 说明 文件.md', '# 中文内容');
  f.write('.pi-agent-joye/extensions/sub/新增.ts', 'export const added = true;');
  f.write('.pi-agent-joye/extensions/ignored.ts', 'ignored');
  f.write('.pi-agent-joye/extensions/local-config.json', '{"local":true}');
  f.write('.pi-agent-joye/unregistered/new.ts', 'unregistered');

  // 即使强制 git add，敏感配置、运行数据和依赖目录也必须排除。
  const forceExcluded = [
    '.pi-agent-joye/auth.json',
    '.pi-agent-joye/settings.json',
    '.pi-agent-joye/sessions/s1.jsonl',
    '.pi-agent-joye/memories/user.md',
    'node_modules/pkg/index.js',
    '.pi-agent-joye/extensions/.worktrees/w/a.ts',
  ];
  for (const p of forceExcluded) f.write(p, 'excluded');
  f.git('add', '-f', '--', ...forceExcluded);

  const syncSnap = gitSourceSnapshot(f.root)!;
  const asyncSnap = (await gitSourceSnapshotAsync(f.root))!;

  assert.deepEqual(asyncSnap, syncSnap);
  assert.equal(JSON.stringify(asyncSnap), JSON.stringify(syncSnap));
  assert.equal(syncSnap.commit, f.git('rev-parse', 'HEAD'));
  assert.equal(syncSnap.tree, f.git('rev-parse', 'HEAD^{tree}'));
  assert.deepEqual(syncSnap.files.map(item => item.path), [...syncSnap.files.map(item => item.path)].sort());

  const byPath = new Map(syncSnap.files.map(item => [item.path, item]));
  assert.deepEqual(byPath.get('HEAD'), { path: 'HEAD', mode: '100644', sha256: hash('literal file named HEAD') });
  assert.deepEqual(byPath.get('src/a.ts'), { path: 'src/a.ts', mode: '100644', sha256: hash('export const a = 2;') });
  assert.deepEqual(byPath.get('src/deleted-dir/d1.ts'), { path: 'src/deleted-dir/d1.ts', mode: 'deleted', sha256: 'deleted' });
  assert.deepEqual(byPath.get('src/deleted-dir/sub/d2.ts'), { path: 'src/deleted-dir/sub/d2.ts', mode: 'deleted', sha256: 'deleted' });
  assert.deepEqual(byPath.get('docs/中文 说明 文件.md'), { path: 'docs/中文 说明 文件.md', mode: '100644', sha256: hash('# 中文内容') });
  assert.deepEqual(byPath.get('scripts/run.sh'), { path: 'scripts/run.sh', mode: '100755', sha256: hash('#!/bin/sh\necho hi\n') });
  assert.deepEqual(byPath.get('.pi-agent-joye/extensions/sub/新增.ts'), {
    path: '.pi-agent-joye/extensions/sub/新增.ts', mode: '100644', sha256: hash('export const added = true;'),
  });
  for (const excluded of [
    ...forceExcluded,
    '.pi-agent-joye/extensions/ignored.ts',
    '.pi-agent-joye/extensions/local-config.json',
    '.pi-agent-joye/unregistered/new.ts',
  ]) {
    assert.equal(byPath.has(excluded), false, `should exclude ${excluded}`);
  }

  // 子目录 cwd 与非规范路径（含 .. 段）下，同步与异步结果同样完全一致。
  const subDir = join(f.root, 'src', 'nested', '..', 'nested');
  const subSync = gitSourceSnapshot(subDir)!;
  const subAsync = (await gitSourceSnapshotAsync(subDir))!;
  assert.deepEqual(subAsync, subSync);
  assert.deepEqual(subSync.files.map(item => item.path), ['deep/b.ts', 'deep/c.ts']);
});

test('同步与异步快照对符号链接、外部 junction、冲突索引及越界父目录保持严格一致', async t => {
  const f = createRepo(t);
  f.write('conflict.txt', 'base\n');
  f.write('link-target-file.ts', 'original');
  f.write('nested/a.ts', 'a');
  f.write('nested/b.ts', 'b');
  f.git('add', '.');
  f.git('commit', '-m', 'base');

  // 制造 unmerged（多 stage）索引条目，验证 ls-files -t --stage 解析与去重一致。
  f.git('checkout', '-b', 'branch-conflict');
  f.write('conflict.txt', 'branch\n');
  f.git('commit', '-am', 'branch change');
  f.git('checkout', '-');
  f.write('conflict.txt', 'main\n');
  f.git('commit', '-am', 'main change');
  try { f.git('merge', 'branch-conflict'); } catch { /* 预期合并冲突 */ }

  // 未跟踪的外部 junction 目录必须被忽略；被链接替换的 tracked 文件只记录链接目标哈希。
  const external = join(f.temp, 'outside-target');
  mkdirSync(external);
  writeFileSync(join(external, 'secret.ts'), 'must not be read');
  symlinkSync(external, join(f.root, 'untracked-junction'), process.platform === 'win32' ? 'junction' : 'dir');
  rmSync(join(f.root, 'link-target-file.ts'));
  symlinkSync(external, join(f.root, 'link-target-file.ts'), process.platform === 'win32' ? 'junction' : 'dir');

  const syncSnap = gitSourceSnapshot(f.root)!;
  const asyncSnap = (await gitSourceSnapshotAsync(f.root))!;
  assert.deepEqual(asyncSnap, syncSnap);
  assert.equal(syncSnap.files.some(item => item.path.startsWith('untracked-junction')), false);
  const linkEntry = syncSnap.files.find(item => item.path === 'link-target-file.ts')!;
  assert.equal(linkEntry.mode, '120000');
  assert.equal(linkEntry.sha256, hash(readlinkSync(join(f.root, 'link-target-file.ts'))));
  assert.equal(syncSnap.files.filter(item => item.path === 'conflict.txt').length, 1);

  // tracked 父目录被外部 junction 替换时，即便缓存命中多文件也必须双双拒绝。
  rmSync(join(f.root, 'nested'), { recursive: true });
  symlinkSync(external, join(f.root, 'nested'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => gitSourceSnapshot(f.root), /Git source parent symlink is not allowed/);
  await assert.rejects(() => gitSourceSnapshotAsync(f.root), /Git source parent symlink is not allowed/);
});

test('同步与异步快照对非 Git 目录、空仓库、损坏 HEAD/index、空提交与 worktree 行为一致', async t => {
  // 1. 非 Git 目录返回 undefined。
  const nonGit = createRepo(t, false);
  nonGit.write('plain.txt', 'hello');
  assert.equal(gitSourceSnapshot(nonGit.root), undefined);
  assert.equal(await gitSourceSnapshotAsync(nonGit.root), undefined);

  // 2. 已 git init 但尚无 HEAD 的空仓库必须抛错，不能降级为 undefined。
  const emptyRepo = createRepo(t, true);
  emptyRepo.write('staged.ts', 'export const x = 1;');
  emptyRepo.git('add', 'staged.ts');
  assert.throws(() => gitSourceSnapshot(emptyRepo.root));
  await assert.rejects(() => gitSourceSnapshotAsync(emptyRepo.root));

  // 3. 空提交（零文件）返回空 files 列表。
  const zeroFiles = createRepo(t, true);
  zeroFiles.git('commit', '--allow-empty', '-m', 'empty');
  const zeroSync = gitSourceSnapshot(zeroFiles.root)!;
  const zeroAsync = (await gitSourceSnapshotAsync(zeroFiles.root))!;
  assert.deepEqual(zeroAsync, zeroSync);
  assert.deepEqual(zeroSync.files, []);

  // 4. 链接 worktree 与含中文路径文件。
  const wtRepo = createRepo(t, true);
  wtRepo.write('.pi-agent-joye/extensions/ext.ts', 'export const ext = 1;');
  wtRepo.write('source.ts', 'export const s = 1;');
  wtRepo.git('add', '.');
  wtRepo.git('commit', '-m', 'wt base');
  const linkedWt = join(wtRepo.temp, 'linked-wt');
  wtRepo.git('worktree', 'add', '--detach', linkedWt, 'HEAD');
  writeFileSync(join(linkedWt, '.pi-agent-joye/extensions/新增.ts'), 'export const added = 1;');
  const wtSync = gitSourceSnapshot(linkedWt)!;
  const wtAsync = (await gitSourceSnapshotAsync(linkedWt))!;
  assert.deepEqual(wtAsync, wtSync);
  assert.ok(wtSync.files.some(item => item.path === '.pi-agent-joye/extensions/新增.ts'));

  // 5. 损坏 HEAD 与损坏 index 均抛错。
  const brokenHead = createRepo(t, true);
  brokenHead.write('a.ts', 'a');
  brokenHead.git('add', '.');
  brokenHead.git('commit', '-m', 'ok');
  writeFileSync(join(brokenHead.root, '.git/HEAD'), 'ref: refs/heads/missing-ref\n');
  assert.throws(() => gitSourceSnapshot(brokenHead.root));
  await assert.rejects(() => gitSourceSnapshotAsync(brokenHead.root));

  const brokenIndex = createRepo(t, true);
  brokenIndex.write('a.ts', 'a');
  brokenIndex.git('add', '.');
  brokenIndex.git('commit', '-m', 'ok');
  writeFileSync(join(brokenIndex.root, '.git/index'), 'corrupt index bytes');
  assert.throws(() => gitSourceSnapshot(brokenIndex.root));
  await assert.rejects(() => gitSourceSnapshotAsync(brokenIndex.root));

  // 6. tracked 文件被替换为目录时双双抛错。
  const dirConflict = createRepo(t, true);
  dirConflict.write('entry.ts', 'file');
  dirConflict.git('add', '.');
  dirConflict.git('commit', '-m', 'ok');
  rmSync(join(dirConflict.root, 'entry.ts'));
  mkdirSync(join(dirConflict.root, 'entry.ts'));
  writeFileSync(join(dirConflict.root, 'entry.ts/child.ts'), 'child');
  assert.throws(() => gitSourceSnapshot(dirConflict.root), /Git source is not a file/);
  await assert.rejects(() => gitSourceSnapshotAsync(dirConflict.root), /Git source is not a file/);
});

test('工作区位于私有目录路径内时，同步与异步快照保持一致', async t => {
  const temp = canonicalPath(mkdtempSync(join(tmpdir(), 'run-files-snap-nested-')));
  const root = join(temp, '.pi-agent-joye', 'delivery-goals', 'worktrees', 'goal-1');
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(temp, 'absent-gitconfig'),
      GIT_CEILING_DIRECTORIES: temp,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(join(root, '.pi-agent-joye'), { recursive: true });
  writeFileSync(join(root, 'index.ts'), 'export const ok = true;');
  writeFileSync(join(root, '.pi-agent-joye/settings.json'), '{"secret":1}');
  git('add', '.');
  git('commit', '-m', 'nested');

  const syncSnap = gitSourceSnapshot(root)!;
  const asyncSnap = (await gitSourceSnapshotAsync(root))!;
  assert.deepEqual(asyncSnap, syncSnap);
  assert.equal(syncSnap.files.some(item => item.path === 'index.ts'), true);
  assert.equal(syncSnap.files.some(item => item.path === '.pi-agent-joye/settings.json'), false);
  assert.equal(syncSnap.files.find(item => item.path === 'index.ts')!.sha256, hash(readFileSync(join(root, 'index.ts'))));
});
