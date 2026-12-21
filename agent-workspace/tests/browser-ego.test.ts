import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import {
  EGO_JUNCTION,
  RESULT_MARKER,
  EgoNotFoundError,
  EgoScriptError,
  resolveEgoBinary,
  createEgoRunner,
  createEgoAdapter,
} from '../src/browser-ego.mjs';

function fakeRunner(handler: (source: string) => any) {
  const scripts: string[] = [];
  const runner = async (source: string) => {
    scripts.push(source);
    return handler(source);
  };
  return { runner: runner as any, scripts };
}

const ok = (result: unknown) => ({ ok: true, exitCode: 0, result, stdout: '', stderr: '', durationMs: 1 });

test('优先用 PATH 里的 ego-browser，其次回退稳定 junction', () => {
  const inPath = resolveEgoBinary({
    envPath: 'C:\\tools;D:\\bin',
    home: 'C:\\Users\\u',
    exists: (p: string) => p === join('D:\\bin', 'ego-browser.exe'),
  });
  assert.equal(inPath.source, 'path');
  assert.equal(inPath.path, join('D:\\bin', 'ego-browser.exe'));

  const viaJunction = resolveEgoBinary({
    envPath: 'C:\\tools',
    home: 'C:\\Users\\u',
    exists: (p: string) => p === join('C:\\Users\\u', EGO_JUNCTION),
  });
  assert.equal(viaJunction.source, 'junction');
  assert.ok(viaJunction.path.includes('active_version_dir'));
});

test('找不到时抛错并带上搜索过的路径', () => {
  assert.throws(
    () => resolveEgoBinary({ envPath: 'C:\\tools', home: 'C:\\Users\\u', exists: () => false }),
    (error: unknown) => {
      assert.ok(error instanceof EgoNotFoundError);
      assert.equal((error as EgoNotFoundError).searched.length, 2);
      return true;
    },
  );
});

test('脚本结果只认带标记的行，且能从 stderr 里取到', async () => {
  const spawnImpl = ((_: string, __: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from('noise\n'));
      child.stderr.emit('data', Buffer.from(`${RESULT_MARKER}{"spaceId":7}\n`));
      child.emit('close', 0);
    }, 0);
    return child;
  }) as any;

  const runner = createEgoRunner({ binary: 'ego-browser', spawnImpl, tmpRoot: tmpdir() });
  const run = await runner('console.log(1)');
  assert.equal(run.ok, true);
  assert.deepEqual(run.result, { spaceId: 7 });
});

test('openSpace 把任务名安全地嵌进脚本', async () => {
  const { runner, scripts } = fakeRunner(() => ok({ spaceId: 3, name: 'a"b', ownership: 'agent', labels: ['p1'] }));
  const adapter = createEgoAdapter({ runner });
  const result = await adapter.openSpace('a"b');
  assert.equal(result.spaceId, 3);
  assert.ok(scripts[0].includes('taskSpace("a\\"b")'));
});

test('goto 把 URL 与页面标签嵌进脚本', async () => {
  const { runner, scripts } = fakeRunner(() => ok({ spaceId: 3, label: 'p1', url: 'http://127.0.0.1:1/' }));
  const adapter = createEgoAdapter({ runner });
  const result = await adapter.goto(3, 'http://127.0.0.1:1/');
  assert.equal(result.url, 'http://127.0.0.1:1/');
  assert.ok(scripts[0].includes('page.goto("http://127.0.0.1:1/")'));
});

test('取消以「空间是否消失」为准：消失即 closed', async () => {
  const { runner } = fakeRunner((source) => {
    if (source.includes('finish')) return ok({ spaceId: 3, remaining: false });
    return ok({ ids: [2] });
  });
  const adapter = createEgoAdapter({ runner });
  let t = 0;
  const receipt = await adapter.cancel(3, { now: () => { t += 5; return t; } });
  assert.equal(receipt.landedState, 'closed');
  assert.equal(receipt.confirmationSource, 'space-absent');
  assert.equal(receipt.browserGone, true);
});

test('finish 失败但空间确实消失，仍判 closed（确认不依赖命令结果）', async () => {
  let call = 0;
  const { runner } = fakeRunner(() => {
    call += 1;
    if (call === 1) return { ok: false, exitCode: 1, result: null, stdout: '', stderr: 'boom', durationMs: 1 };
    return ok({ ids: [] });
  });
  const adapter = createEgoAdapter({ runner });
  const receipt = await adapter.cancel(3);
  assert.equal(receipt.landedState, 'closed');
});

test('空间还在时取消落 unknown，不假装成功', async () => {
  const { runner } = fakeRunner((source) => {
    if (source.includes('finish')) return ok({ spaceId: 3, remaining: true });
    return ok({ ids: [3] });
  });
  const adapter = createEgoAdapter({ runner });
  const receipt = await adapter.cancel(3);
  assert.equal(receipt.landedState, 'unknown');
  assert.equal(receipt.confirmationSource, 'timed_out');
  assert.equal(receipt.reason, 'space_still_present');
});

test('handOff 只交出控制权，不调用 finish', async () => {
  const { runner, scripts } = fakeRunner(() => ok({ spaceId: 3, ownership: 'user' }));
  const adapter = createEgoAdapter({ runner });
  const result = await adapter.handOff(3);
  assert.equal(result.ownership, 'user');
  assert.ok(scripts[0].includes('handOff()'));
  assert.ok(!scripts[0].includes('finish'));
});

test('脚本失败时抛 EgoScriptError', async () => {
  const { runner } = fakeRunner(() => ({ ok: false, exitCode: 1, result: null, stdout: '', stderr: 'x', durationMs: 1 }));
  const adapter = createEgoAdapter({ runner });
  await assert.rejects(() => adapter.goto(3, 'http://x/'), (error: unknown) => {
    assert.ok(error instanceof EgoScriptError);
    return true;
  });
});

test('临时脚本目录会被清理', async () => {
  const root = join(tmpdir(), `ego-runner-test-${Date.now()}`);
  const { mkdirSync } = await import('node:fs');
  mkdirSync(root, { recursive: true });
  const spawnImpl = ((_: string, __: string[], options: any) => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      // 脚本文件此时应该已写入磁盘
      const dirs = readdirSync(options?.cwd ?? root);
      child.stderr.emit('data', Buffer.from(`${RESULT_MARKER}{"ok":true}\n`));
      child.emit('close', 0);
    }, 0);
    return child;
  }) as any;
  const runner = createEgoRunner({ binary: 'ego-browser', spawnImpl, tmpRoot: root });
  const run = await runner('1');
  assert.equal(run.ok, true);
  assert.deepEqual(readdirSync(root), []);
  assert.equal(existsSync(root), true);
});

test('已取消的调用不会启动 CLI', async () => {
  const control = new AbortController(); control.abort();
  const runner = createEgoRunner({binary:'ego',spawnImpl:()=>{throw Error('不得启动');}});
  await assert.rejects(runner('',{signal:control.signal}), /aborted before start/);
});

test('取消后即使 CLI 返回成功回执也保留未知', async () => {
  const control = new AbortController();
  let killed = 0;
  const runner = createEgoRunner({binary:'ego',spawnImpl:()=>{
    const child:any = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = ()=>{killed++; child.emit('close',0);};
    setImmediate(()=>{
      child.stdout.emit('data',Buffer.from(`${RESULT_MARKER}{"done":true}\n`));
      control.abort();
    });
    return child;
  }});
  await assert.rejects(runner('',{signal:control.signal}), /outcome unknown/);
  assert.equal(killed,1);
});

test('输出超限不会被当成成功或自动重跑', async () => {
  let starts=0;
  const runner=createEgoRunner({binary:'ego',maxOutputBytes:4,spawnImpl:()=>{
    starts++;
    const child:any=new EventEmitter();
    child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>{};
    setImmediate(()=>child.stderr.emit('data',Buffer.from('too much output')));
    return child;
  }});
  await assert.rejects(runner(''), /output limit exceeded/);
  assert.equal(starts,1);
});
