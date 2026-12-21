import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('test bootstrap isolates inherited mail credentials and disk fallback before extension load', () => {
  const root = mkdtempSync(join(tmpdir(), 'mail-isolation-sentinel-'));
  const mail = join(root, 'mail');
  mkdirSync(mail);
  const credential = join(mail, 'qq-mail-credential.json');
  writeFileSync(credential, JSON.stringify({ address: 'fixture@qq.com', protectedAuthCode: 'synthetic-not-a-credential' }));
  const db = join(mail, 'mail.db');
  writeFileSync(db, 'do not touch');
  const bootstrap = new URL('./helpers/isolated-environment.mjs', import.meta.url);
  const code = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { existsSync } from 'node:fs';
    await import(${JSON.stringify(bootstrap.href)});
    const { qqMailConfig } = await import(${JSON.stringify(new URL('../src/qq-mail.ts', import.meta.url).href)});
    const { smtpMailConfig } = await import(${JSON.stringify(new URL('../src/smtp-mail.ts', import.meta.url).href)});
    assert.equal(qqMailConfig(process.env.PI_CODING_AGENT_DIR).sync, undefined, 'inherited QQ configuration must be disabled');
    assert.equal(smtpMailConfig().configured, false, 'inherited SMTP configuration must be disabled');
    assert.notEqual(process.env.PI_AGENT_MAIL_DB, ${JSON.stringify(db)});
    assert.notEqual(process.env.PI_CODING_AGENT_DIR, ${JSON.stringify(root)});
    assert.equal(existsSync(join(process.env.PI_CODING_AGENT_DIR, 'mail', 'qq-mail-credential.json')), false);
    let subprocessCalls = 0;
    childProcess.execFile = () => { subprocessCalls++; throw Error('external process blocked by test'); };
    syncBuiltinESMExports();
    process.env.PI_AGENT_WORKSPACE_ROLE = 'main';
    const { default: extension } = await import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)});
    const handlers = new Map();
    try { await extension({registerTool(){}, on(name, fn){handlers.set(name, fn);}}); }
    finally { await handlers.get('session_shutdown')?.(); }
    assert.equal(subprocessCalls, 0, 'loading main extension must not launch a mail sync');
  `;
  for (const source of ['environment', 'file', 'default']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', code], {
      encoding: 'utf8', timeout: 20000, windowsHide: true,
      env: { ...process.env, PI_CODING_AGENT_DIR: root, PI_AGENT_MAIL_DB: db,
        PI_AGENT_MAIL_INBOX: mail, QQ_MAIL_CREDENTIAL_FILE: source === 'default' ? '' : credential,
        QQ_MAIL_ADDRESS: source === 'environment' ? 'fixture@qq.com' : '', QQ_MAIL_AUTH_CODE: source === 'environment' ? 'synthetic' : '',
        PI_AGENT_SMTP_HOST: 'smtp.example.test', PI_AGENT_SMTP_USER: 'fixture',
        PI_AGENT_SMTP_PASSWORD: 'synthetic', PI_AGENT_SMTP_FROM: 'fixture@example.test' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(db, 'utf8'), 'do not touch');
    assert.equal(existsSync(db + '-wal'), false);
  }
});
