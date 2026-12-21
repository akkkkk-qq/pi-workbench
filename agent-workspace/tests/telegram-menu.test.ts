import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startWorkbenchMenuSync, syncWorkbenchMenu, WORKBENCH_MENU } from '../src/telegram-menu.ts';

test('main menu replaces a stale bot menu and verifies the result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-menu-'));
  try {
    writeFileSync(join(dir, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 'test-token' } } }));
    let commands: Array<{ command: string; description: string }> = [{ command: 'old', description: 'old' }];
    let writes = 0;
    const request = (async (url: string, init?: RequestInit) => {
      assert.match(url, /^https:\/\/api\.telegram\.org\/bottest-token\//);
      if (url.endsWith('/setMyCommands')) {
        writes++;
        commands = JSON.parse(String(init?.body)).commands;
        return { ok: true, json: async () => ({ ok: true }) } as Response;
      }
      return { ok: true, json: async () => ({ ok: true, result: commands }) } as Response;
    }) as typeof fetch;
    await syncWorkbenchMenu(dir, request);
    assert.deepEqual(commands, WORKBENCH_MENU);
    await syncWorkbenchMenu(dir, request);
    assert.equal(writes, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('one transient menu query failure recovers without a false connection warning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-menu-retry-'));
  try {
    writeFileSync(join(dir, 'telegram.json'), JSON.stringify({ profiles: { default: { botToken: 'test-token' } } }));
    let calls = 0;
    const warnings: string[] = [];
    const request = (async () => {
      if (++calls === 1) throw Error('temporary network failure');
      return { ok: true, json: async () => ({ ok: true, result: WORKBENCH_MENU }) } as Response;
    }) as typeof fetch;
    const stop = startWorkbenchMenuSync(dir, message => warnings.push(message), request, 60_000);
    await new Promise(resolve => setTimeout(resolve, 30));
    stop();
    assert.equal(calls, 2);
    assert.deepEqual(warnings, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
