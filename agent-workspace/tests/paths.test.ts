import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { canonicalPath, canonicalPendingPath, samePath } from '../src/fs-paths.mjs';

// 这些工具函数存在的理由：Windows 上同一个目录可能有短名（CI 的 RUNNER~1）、
// 链接与不同大小写等多种写法，Git 与子进程返回的形式还未必一致。
test('同一目录的不同写法按系统最终路径视为同一位置', t => {
  const root = mkdtempSync(join(tmpdir(), 'paths-identity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'target');
  mkdirSync(target);
  const link = join(root, 'alias');
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(canonicalPath(link), canonicalPath(target));
  assert.ok(samePath(link, target));
  if (process.platform === 'win32') assert.ok(samePath(target, target.toUpperCase()));
  // 尚不存在的子路径展开到最近的已存在祖先，保留剩余部分。
  assert.equal(canonicalPendingPath(join(link, 'later', 'file.txt')), join(canonicalPath(target), 'later', 'file.txt'));
  // 不存在的路径不能抛错，调用方再各自判断是否需要存在。
  assert.ok(isAbsolute(canonicalPath(join(root, 'missing'))));
});
