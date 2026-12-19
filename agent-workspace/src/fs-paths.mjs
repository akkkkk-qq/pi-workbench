// 路径身份统一：Windows 的 `fs.realpathSync` 不展开 8.3 短名（例如 CI 里的 `RUNNER~1`），
// 而 Git、Python 等子进程返回的是长路径；只按字符串比较会把同一目录判成两个位置。
// `realpathSync.native` 走系统接口，能展开短名，因此路径身份比较统一从这里取。
// 同时被 TypeScript 模块与 runner/监督器等原生 ESM 脚本使用，所以用 .mjs 实现。
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export function canonicalPath(path) {
  try { return process.platform === 'win32' ? realpathSync.native(path) : realpathSync(path); }
  catch { return resolve(path); }
}

/** 尚不存在的路径也要能比较：展开最近的已存在祖先，其余部分按字面保留。 */
export function canonicalPendingPath(path) {
  const absolute = resolve(path);
  const tail = [];
  let existing = absolute;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    tail.unshift(basename(existing));
    existing = parent;
  }
  return join(canonicalPath(existing), ...tail);
}

/** Windows 盘符与短名大小写不敏感，其余平台按原样比较。 */
export function samePath(a, b) {
  const left = canonicalPath(a), right = canonicalPath(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
