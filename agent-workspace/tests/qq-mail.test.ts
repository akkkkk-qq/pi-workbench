import './helpers/isolated-environment.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { qqMailConfig } from '../src/qq-mail.ts';

test('Cloudflare source disables QQ even with QQ credentials configured',()=>{
  const keys=['PI_AGENT_MAIL_SOURCE','QQ_MAIL_ADDRESS','PI_AGENT_MAIL_INBOX'];
  const old=keys.map(key=>process.env[key]);
  try {
    process.env.PI_AGENT_MAIL_SOURCE='cloudflare_gateway';process.env.QQ_MAIL_ADDRESS='fixture@qq.com';
    delete process.env.PI_AGENT_MAIL_INBOX;
    const config=qqMailConfig('D:/safe-test');
    assert.equal(config.sync,undefined);assert.equal(config.account,undefined);
    assert.match(config.inbox!,/cloudflare-inbox$/);
  } finally { keys.forEach((key,i)=>{if(old[i]===undefined)delete process.env[key];else process.env[key]=old[i];}); }
});

test('QQ adapter is disabled without address and diagnoses missing authorization locally',async()=>{
  const oldAddress=process.env.QQ_MAIL_ADDRESS,oldCode=process.env.QQ_MAIL_AUTH_CODE;
  try {
    delete process.env.QQ_MAIL_ADDRESS;delete process.env.QQ_MAIL_AUTH_CODE;
    assert.equal(qqMailConfig('D:/safe-test').sync,undefined);
    process.env.QQ_MAIL_ADDRESS='agent@qq.com';
    const cfg=qqMailConfig('D:/safe-test');
    assert.match(cfg.inbox!,/mail[\\/]inbox$/);
    assert.deepEqual(await cfg.sync!(),['QQ_MAIL_AUTH_CODE 未设置，且没有 DPAPI 凭据']);
  } finally {
    if(oldAddress===undefined)delete process.env.QQ_MAIL_ADDRESS;else process.env.QQ_MAIL_ADDRESS=oldAddress;
    if(oldCode===undefined)delete process.env.QQ_MAIL_AUTH_CODE;else process.env.QQ_MAIL_AUTH_CODE=oldCode;
  }
});

test('QQ backlog batching always selects the oldest unprocessed UIDs',()=>{
  const python=process.env.PI_SEARCH_PYTHON||'C:/Program Files/Python312/python.exe';
  const script=resolve(import.meta.dirname,'..','scripts','qq-imap-sync.py');
  const code=[
    'import importlib.util,sys',
    'spec=importlib.util.spec_from_file_location("qq_sync",sys.argv[1])',
    'module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)',
    'print(",".join(x.decode() for x in module.oldest_uids(b"1 2 3 4 5",2)))',
  ].join(';');
  assert.equal(execFileSync(python,['-c',code,script],{encoding:'utf8',env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}}).trim(),'1,2');
});
