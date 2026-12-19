import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnPi, spawnPiSync} from './windows-runtime.mjs';
test('Windows 解析真实 Pi 并通过独立 RPC 返回状态，不调用模型', async () => {
  const version = spawnPiSync(['--version'], {encoding:'utf8', timeout:30000});
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /\d+\.\d+\.\d+/);
  const child = spawnPi(['--mode','rpc','--no-session','--no-extensions','--no-skills','--no-context-files','--no-prompt-templates'], {stdio:['pipe','pipe','pipe']});
  try {
    const result = await new Promise((resolve, reject) => {
      let buffer = '';
      const timeout = setTimeout(() => reject(Error('RPC 状态超时')), 30000);
      child.once('error', e => {clearTimeout(timeout); reject(e);});
      child.stdout.on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0,end); buffer = buffer.slice(end+1);
          try { const value = JSON.parse(line); if (value.id === 'feishu-probe') { clearTimeout(timeout); resolve(value); } } catch {}
        }
      });
      child.stdin.write(JSON.stringify({id:'feishu-probe',type:'get_state'})+'\n');
    });
    assert.equal(result.success, true);
  } finally { child.kill(); }
});

test('Windows 飞书 Pi RPC 以 worker 角色加载扩展时不激活 pi-telegram（避免回答泄漏到 Telegram）', async () => {
  const child = spawnPi(['--mode', 'rpc', '--no-session'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  try {
    const result = await new Promise((resolve, reject) => {
      let buffer = '';
      const timeout = setTimeout(() => reject(Error('RPC 状态超时')), 30000);
      child.once('error', (e) => { clearTimeout(timeout); reject(e); });
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          try { const value = JSON.parse(line); if (value.id === 'feishu-tg-check') { clearTimeout(timeout); resolve(value); } } catch {}
        }
      });
      child.stdin.write(JSON.stringify({ id: 'feishu-tg-check', type: 'get_state' }) + '\n');
    });
    assert.equal(result.success, true);
    // pi-telegram 若误加载会输出 delete-approval: ready；隔离成功时 Telegram section registry 不可用
    assert.doesNotMatch(stderr, /delete-approval: ready/);
    assert.match(stderr, /Telegram section registry not available/);
  } finally { child.kill(); }
});
