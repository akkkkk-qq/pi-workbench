import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import agentWorkspace from '../src/index.ts';

async function harness(role: string, run: (path: string, handlers: Map<string, (...args: any[]) => any>, pi: ExtensionAPI) => Promise<void>, failTool?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'extension-health-'));
  const path = join(dir, '.runtime', 'workbench-health.json');
  const values: Record<string, string | undefined> = {
    PI_AGENT_WORKSPACE_ROLE: role, PI_AGENT_WORKSPACE_DB: ':memory:', PI_AGENT_DELIVERY_DB: ':memory:',
    PI_AGENT_MAIL_DB: ':memory:', PI_AGENT_MAIL_INBOX: undefined,
    QQ_MAIL_ADDRESS: undefined, QQ_MAIL_CREDENTIAL_FILE: join(dir, 'absent-credential.json'),
    PI_AGENT_WORKBENCH_HEALTH_PATH: path, PI_AGENT_WORKBENCH_INSTANCE_ID: randomUUID(),
  };
  const previous = Object.keys(values).map(key => process.env[key]);
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = { on: (event: string, handler: (...args: any[]) => any) => handlers.set(event, handler),
    registerTool: (tool: { name: string }) => { if (tool.name === failTool) throw Error('fixture registration failure'); } } as unknown as ExtensionAPI;
  try { await run(path, handlers, pi); }
  finally {
    await handlers.get('session_shutdown')?.();
    Object.keys(values).forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
    rmSync(dir, { recursive: true, force: true });
  }
}

test('real extension initialization, session and shutdown publish distinct observations', async () => {
  await harness('main', async (path, handlers, pi) => {
    await agentWorkspace(pi);
    let receipt = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(receipt.lifecycle, 'ready');
    assert.equal(receipt.sessionReady, false, 'factory completion is not session completion');
    await handlers.get('session_start')?.({}, { isIdle: () => false, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => 'test-session' } });
    receipt = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(receipt.sessionReady, true);
    assert.equal(receipt.activity, 'busy');
    assert.equal(receipt.relayActive, false, 'unpatched runtime does not become an active relay');
    assert.equal(receipt.telegram.ownership, 'unknown');
    await handlers.get('session_shutdown')?.();
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).lifecycle, 'stopped');
  });
});

test('factory failure publishes failure even when Pi drops the extension without shutdown', async () => {
  await harness('main', async (path, _handlers, pi) => {
    await assert.rejects(agentWorkspace(pi), /fixture registration failure/);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).lifecycle, 'failed');
  }, 'mail_read');
});

test('auxiliary extension ignores inherited launcher health environment', async () => {
  await harness('interactive', async (path, _handlers, pi) => {
    await agentWorkspace(pi);
    assert.equal(existsSync(path), false);
  });
});
