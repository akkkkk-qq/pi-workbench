import assert from 'node:assert/strict';
import test from 'node:test';
import { smtpMailConfig } from '../src/smtp-mail.ts';

const keys=['PI_AGENT_SMTP_HOST','PI_AGENT_SMTP_PORT','PI_AGENT_SMTP_USER','PI_AGENT_SMTP_PASSWORD','PI_AGENT_SMTP_FROM'] as const;

test('SMTP sending stays disabled until every credential setting is present',()=>{
  const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  try {
    for(const key of keys) delete process.env[key];
    assert.equal(smtpMailConfig().configured,false);
    process.env.PI_AGENT_SMTP_HOST='smtp.example.test';
    process.env.PI_AGENT_SMTP_USER='agent@example.test';
    process.env.PI_AGENT_SMTP_PASSWORD='test-only-secret';
    assert.equal(smtpMailConfig().configured,false);
    process.env.PI_AGENT_SMTP_FROM='agent@example.test';
    assert.equal(smtpMailConfig().configured,true);
  } finally {
    for(const key of keys) saved[key]===undefined?delete process.env[key]:process.env[key]=saved[key];
  }
});
