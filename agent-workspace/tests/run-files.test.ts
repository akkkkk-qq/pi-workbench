import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { artifact, baseline, diffBaseline, gitSourceSnapshot, hash } from '../src/run-files.mjs';
import { canonicalPath } from '../src/fs-paths.mjs';

function fixture(t: TestContext, initialize = true) {
  // 快照以系统最终路径为键；临时目录在 CI 上是 8.3 短名，先展开再拼断言路径。
  const temp = canonicalPath(mkdtempSync(join(tmpdir(), 'run-files-中文 空格-')));
  const root = join(temp, 'project');
  mkdirSync(root);
  const write = (path: string, content = 'fixture content') => {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
    return absolute;
  };
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(temp, 'absent-gitconfig'), GIT_CEILING_DIRECTORIES: temp },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  if (initialize) {
    git('init');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'core.autocrlf', 'false');
    write('.gitignore', '**/node_modules/\n**/worktrees/\n.pi-agent-joye/sessions/\n.pi-agent-joye/*.db*\n.pi-agent-joye/auth.json\n.pi-agent-joye/extensions/ignored.ts\n');
    write('source.ts', 'export const root = 1;');
    write('.pi-agent-joye/extensions/notion.ts', 'export const notion = 1;');
    write('.pi-agent-joye/lib/helper.ts', 'export const helper = 1;');
    write('.pi-agent-joye/README-source.md', 'tracked source documentation');
    git('add', '.');
    git('commit', '-m', 'fixture baseline');
  }
  return { temp, root, write, git, scan: () => baseline(root, join(root, 'evidence')) };
}

test('受控私有源码进入 baseline/artifact，未提交新增源码和删除进入 diff', t => {
  const f = fixture(t);
  const source = join(f.root, '.pi-agent-joye/extensions/notion.ts');
  const removed = join(f.root, '.pi-agent-joye/lib/helper.ts');
  const before = f.scan();
  assert.equal(before[source], hash(readFileSync(source)));
  assert.equal(artifact(source, f.root).sha256, before[source]);
  assert.ok(before[join(f.root, '.pi-agent-joye/README-source.md')]);
  f.write('.pi-agent-joye/extensions/notion.ts', 'export const notion = 2;');
  const added = f.write('.pi-agent-joye/extensions/new-notion/index.ts', 'export const added = true;');
  rmSync(removed);
  const after = f.scan(), diff = diffBaseline(before, after);
  assert.deepEqual(diff.changed.map(item => item.path), [source]);
  assert.deepEqual(diff.added.map(item => item.path), [added]);
  assert.deepEqual(diff.removed.map(item => item.path), [removed]);
  assert.equal(artifact(added, f.root).sha256, after[added]);
  assert.equal(artifact('source.ts', f.root).sha256, after[join(f.root, 'source.ts')]);
});

test('ignored 源码、私有新增配置及运行数据保持排除，强制跟踪也不能放行敏感路径', t => {
  const f = fixture(t);
  const excluded = [
    '.pi-agent-joye/auth.json',
    '.pi-agent-joye/agent-workspace.db-wal',
    '.pi-agent-joye/sessions/session.jsonl',
    '.pi-agent-joye/extensions/ignored.ts',
    '.pi-agent-joye/extensions/local-config.json',
    '.pi-agent-joye/unregistered/new.ts',
    '.pi-agent-joye/local-secrets.env',
    '.pi-agent-joye/settings.json',
    '.pi-agent-joye/mem0-config.json',
    '.pi-agent-joye/extensions/nested/credentials.json',
    '.pi-agent-joye/mail/message.eml',
    '.pi-agent-joye/mem0-data-old-2025/rebuild.py',
    '.pi-agent-joye/memories/user/preferences.md',
    '.pi-agent-joye/memories-archive-test/feedback/note.md',
    '.pi-agent-joye/.memories-stage-test/traps/note.md',
  ];
  for (const path of excluded) f.write(path, 'synthetic excluded fixture');
  // 故意绕过 ignore，证明 Git 跟踪并不覆盖敏感路径的拒绝规则。
  f.git('add', '-f', '--', ...excluded.filter(path => ![
    '.pi-agent-joye/extensions/ignored.ts', '.pi-agent-joye/extensions/local-config.json', '.pi-agent-joye/unregistered/new.ts',
  ].includes(path)));
  const scan = f.scan(), snapshot = gitSourceSnapshot(f.root)!;
  for (const path of excluded) {
    assert.equal(scan[join(f.root, path)], undefined, path);
    assert.throws(() => artifact(path, f.root), /excluded baseline directory/, path);
    assert.equal(snapshot.files.some(file => file.path === path), false, path);
  }
  assert.equal(snapshot.files.some(file => file.path === '.pi-agent-joye/extensions/notion.ts'), true);
});

test('嵌套依赖、递归 worktrees 和显式证据目录不进入 baseline', t => {
  const f = fixture(t);
  const excluded = [
    'node_modules/pkg/index.js',
    '.pi-agent-joye/extensions/notion/node_modules/pkg/index.js',
    '.claude/worktrees/recursive/source.ts',
    '.pi-agent-joye/extensions/notion/.worktrees/recursive/source.ts',
    '.pi-agent-joye/extensions/notion/worktrees/recursive/source.ts',
  ];
  for (const path of excluded) f.write(path);
  f.git('add', '-f', '--', ...excluded);
  const evidence = f.write('evidence/result.json');
  const scan = f.scan();
  for (const path of excluded) {
    assert.equal(scan[join(f.root, path)], undefined);
    assert.throws(() => artifact(path, f.root), /excluded baseline directory/);
  }
  assert.equal(scan[evidence], undefined);
  const snapshot = gitSourceSnapshot(f.root)!;
  for (const path of excluded) assert.equal(snapshot.files.some(file => file.path === path), false);
});

test('非 Git 工作区保守排除整个私有目录，普通文件仍可取证', t => {
  const f = fixture(t, false);
  const normal = f.write('ordinary.txt');
  const source = f.write('.pi-agent-joye/extensions/notion.ts');
  assert.equal(f.scan()[source], undefined);
  assert.ok(f.scan()[normal]);
  assert.throws(() => artifact(source, f.root), /excluded baseline directory/);
  assert.equal(artifact(normal, f.root).sha256, hash(readFileSync(normal)));
  assert.equal(gitSourceSnapshot(f.root), undefined);
});

test('目录链接、内部别名及外部 junction 都不扫描，artifact 不解引用链接', t => {
  const f = fixture(t);
  const external = join(f.temp, 'outside');
  mkdirSync(external);
  writeFileSync(join(external, 'outside.ts'), 'outside source');
  const links = [
    ['external-link', external, 'outside.ts'],
    ['internal-link', join(f.root, '.pi-agent-joye/extensions'), 'notion.ts'],
    ['.pi-agent-joye/extensions/linked-source', external, 'outside.ts'],
  ];
  for (const [link, target] of links) symlinkSync(target, join(f.root, link), process.platform === 'win32' ? 'junction' : 'dir');
  const scan = f.scan();
  for (const [link, , file] of links) {
    assert.equal(scan[join(f.root, link, file)], undefined);
    assert.throws(() => artifact(join(link, file), f.root), /symlink/);
  }
  assert.equal(scan[join(external, 'outside.ts')], undefined);
  assert.throws(() => artifact(join(external, 'outside.ts'), f.root), /outside workspace/);
  assert.throws(() => artifact('../outside/outside.ts', f.root), /outside workspace/);
});

test('快照稳定排序，未提交内容、新增源码、tracked 文件及整目录删除均改变快照', t => {
  const f = fixture(t);
  const before = gitSourceSnapshot(f.root)!;
  assert.equal(before.commit, f.git('rev-parse', 'HEAD'));
  assert.equal(before.tree, f.git('rev-parse', 'HEAD^{tree}'));
  assert.deepEqual(gitSourceSnapshot(f.root), before);
  f.write('.pi-agent-joye/extensions/notion.ts', 'export const notion = 99;');
  f.write('.pi-agent-joye/extensions/new.ts', 'export const newSource = true;');
  rmSync(join(f.root, '.pi-agent-joye/lib'), { recursive: true });
  const after = gitSourceSnapshot(f.root)!;
  assert.equal(after.commit, before.commit);
  assert.equal(after.tree, before.tree);
  assert.notDeepEqual(after, before);
  assert.equal(after.files.find(file => file.path === '.pi-agent-joye/extensions/notion.ts')!.sha256, hash('export const notion = 99;'));
  assert.equal(after.files.some(file => file.path === '.pi-agent-joye/extensions/new.ts'), true);
  assert.deepEqual(after.files.find(file => file.path === '.pi-agent-joye/lib/helper.ts'), {
    path: '.pi-agent-joye/lib/helper.ts', mode: 'deleted', sha256: 'deleted',
  });
  assert.deepEqual(after.files.map(file => file.path), after.files.map(file => file.path).sort());
  assert.deepEqual(gitSourceSnapshot(f.root), after);
});

test('快照记录 HEAD commit/tree，空提交及内容提交分别更新身份', t => {
  const f = fixture(t), initial = gitSourceSnapshot(f.root)!;
  f.git('commit', '--allow-empty', '-m', 'empty identity change');
  const empty = gitSourceSnapshot(f.root)!;
  assert.notEqual(empty.commit, initial.commit);
  assert.equal(empty.tree, initial.tree);
  assert.deepEqual(empty.files, initial.files);
  f.write('source.ts', 'export const root = 2;');
  f.git('add', 'source.ts');
  f.git('commit', '-m', 'source change');
  const changed = gitSourceSnapshot(f.root)!;
  assert.notEqual(changed.commit, empty.commit);
  assert.notEqual(changed.tree, empty.tree);
  assert.notDeepEqual(changed.files, empty.files);
});

test('Git 存在但 HEAD 损坏时快照抛错，不能降级为非 Git', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, '.git/HEAD'), 'ref: refs/heads/missing-fixture-branch\n');
  assert.throws(() => gitSourceSnapshot(f.root));
});

test('私有源码区由 Git 当前跟踪路径决定，不把任意新目录当作源码区', t => {
  const f = fixture(t);
  const unknown = f.write('.pi-agent-joye/scripts/new-script.py', 'print("source")');
  assert.equal(f.scan()[unknown], undefined);
  f.write('.pi-agent-joye/scripts/tracked.py', 'print("tracked")');
  f.git('add', '.pi-agent-joye/scripts/tracked.py');
  assert.equal(f.scan()[unknown], hash('print("source")'));
  assert.equal(artifact(unknown, f.root).sha256, hash('print("source")'));
});

test('文件类型或链接目标变化进入快照，链接目标内容不会被读取', t => {
  const f = fixture(t), path = join(f.root, 'source.ts');
  const before = gitSourceSnapshot(f.root)!;
  const target = join(f.temp, 'target');
  mkdirSync(target);
  rmSync(path);
  // Windows junction 无需文件 symlink 特权，同样能验证文件到链接的类型变化。
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = gitSourceSnapshot(f.root)!;
  assert.notDeepEqual(linked, before);
  assert.equal(linked.files.find(file => file.path === 'source.ts')!.mode, '120000');
  writeFileSync(join(target, 'private.txt'), 'target contents must not be read');
  assert.deepEqual(gitSourceSnapshot(f.root), linked);
  rmSync(path, { recursive: true });
  const other = join(f.temp, 'other-target');
  mkdirSync(other);
  symlinkSync(other, path, process.platform === 'win32' ? 'junction' : 'dir');
  assert.notDeepEqual(gitSourceSnapshot(f.root), linked);
  assert.equal(f.scan()[path], undefined);
  assert.throws(() => artifact(path, f.root), /symlink/);
});

test('tracked 父目录被外部链接替换时快照拒绝越界读取', t => {
  const f = fixture(t), source = join(f.root, '.pi-agent-joye/extensions');
  const external = join(f.temp, 'external-source');
  mkdirSync(external);
  writeFileSync(join(external, 'notion.ts'), 'external content');
  rmSync(source, { recursive: true });
  symlinkSync(external, source, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => gitSourceSnapshot(f.root), /symlink/);
  assert.equal(f.scan()[join(external, 'notion.ts')], undefined);
  assert.throws(() => artifact('.pi-agent-joye/extensions/notion.ts', f.root), /symlink/);
});

test('Git 索引读取失败时快照抛错，baseline 私有准入保守关闭', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, '.git/index'), 'corrupt fixture index');
  assert.throws(() => gitSourceSnapshot(f.root));
  assert.equal(f.scan()[join(f.root, '.pi-agent-joye/extensions/notion.ts')], undefined);
});

test('Windows 也能通过 Git 索引 mode 识别执行属性变化', t => {
  const f = fixture(t);
  f.git('config', 'core.filemode', 'false');
  const before = gitSourceSnapshot(f.root)!;
  f.git('update-index', '--chmod=+x', 'source.ts');
  const after = gitSourceSnapshot(f.root)!;
  if (process.platform === 'win32') {
    assert.notDeepEqual(after, before);
    assert.equal(after.files.find(file => file.path === 'source.ts')!.mode, '100755');
  } else {
    // Unix 以工作树实际执行位为准，索引不会覆盖工作树文件的真实类型。
    assert.equal(after.files.find(file => file.path === 'source.ts')!.mode, '100644');
  }
});

test('真实 Git worktree 的 .git 文件入口同样纳入私有源码与新增文件', t => {
  const f = fixture(t), worktree = join(f.temp, 'linked-worktree');
  f.git('worktree', 'add', '--detach', worktree, 'HEAD');
  const source = join(worktree, '.pi-agent-joye/extensions/notion.ts');
  const added = join(worktree, '.pi-agent-joye/extensions/新增 源码.ts');
  writeFileSync(added, 'export const added = true;');
  const scan = baseline(worktree, join(worktree, 'evidence'));
  assert.equal(scan[source], hash(readFileSync(source)));
  assert.equal(scan[added], artifact(added, worktree).sha256);
  const snapshot = gitSourceSnapshot(worktree)!;
  assert.equal(snapshot.commit, f.git('rev-parse', 'HEAD'));
  assert.ok(snapshot.files.some(file => file.path === '.pi-agent-joye/extensions/新增 源码.ts'));
});

test('工作区本身位于私有目录内时，普通产物仍可准入，私有文件继续排除', t => {
  // 交付工作区默认在 .pi-agent-joye/delivery-goals/worktrees/<goal> 之下；
  // 私有判定若用绝对路径，会把整个工作区当成私有目录，任何产物都无法提交。
  const temp = mkdtempSync(join(tmpdir(), 'run-files-nested-'));
  const root = join(temp, '.pi-agent-joye', 'delivery-goals', 'worktrees', 'goal');
  mkdirSync(root, { recursive: true });
  const write = (path: string, content = 'nested fixture') => {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
    return absolute;
  };
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(temp, 'absent-gitconfig'), GIT_CEILING_DIRECTORIES: temp },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  git('init');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'core.autocrlf', 'false');
  write('.gitignore', '**/node_modules/\n**/worktrees/\n.pi-agent-joye/sessions/\n');
  write('source.ts', 'export const nested = 1;');
  const deliverable = write('acceptance-reports/run-1/workbench-guide.html', '<html>ok</html>');
  write('workbench-guide.html', '<html>ok</html>');
  const privateConfig = write('.pi-agent-joye/settings.json', '{"private":true}');
  git('add', '.');
  git('commit', '-m', 'nested fixture');

  const real = canonicalPath(root);
  assert.equal(artifact('acceptance-reports/run-1/workbench-guide.html', real).sha256, hash(readFileSync(deliverable)));
  assert.equal(artifact('workbench-guide.html', real).sha256, hash(readFileSync(deliverable)));
  assert.throws(() => artifact('.pi-agent-joye/settings.json', real), /excluded baseline/);
  const scan = baseline(real, join(real, 'evidence'));
  assert.ok(scan[join(real, 'source.ts')], '普通工作区文件应进入基线');
  assert.equal(scan[privateConfig], undefined, '工作区内的私有配置仍被排除');
});

test('可用时快照记录执行权限变化', t => {
  if (process.platform === 'win32') return t.skip('Windows chmod 不提供 Unix 可执行位语义');
  const f = fixture(t), before = gitSourceSnapshot(f.root)!;
  chmodSync(join(f.root, 'source.ts'), 0o755);
  assert.notDeepEqual(gitSourceSnapshot(f.root), before);
  assert.equal(gitSourceSnapshot(f.root)!.files.find(file => file.path === 'source.ts')!.mode, '100755');
});
