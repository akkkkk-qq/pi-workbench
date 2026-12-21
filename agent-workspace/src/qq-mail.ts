import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const exec=promisify(execFile);
export function qqMailConfig(piDir:string) {
  // External Cloudflare puller owns network access and sync health; Pi scans local JSON only.
  if(process.env.PI_AGENT_MAIL_SOURCE==='cloudflare_gateway') return {
    account:undefined,inbox:process.env.PI_AGENT_MAIL_INBOX || join(piDir,'mail','cloudflare-inbox'),sync:undefined,
  };
  const address=process.env.QQ_MAIL_ADDRESS?.trim();
  const root=join(piDir,'mail');
  const credential=process.env.QQ_MAIL_CREDENTIAL_FILE || join(root,'qq-mail-credential.json');
  let stored=false;
  try { const data=JSON.parse(readFileSync(credential,'utf8'));stored=!!data.address && !!data.protectedAuthCode; } catch {}
  if(!address && !stored) return {account:undefined,inbox:undefined,sync:undefined};
  let storedAddress:string|undefined;
  try { storedAddress=String(JSON.parse(readFileSync(credential,'utf8')).address||'').trim()||undefined; } catch {}
  const inbox=join(root,'inbox');
  return {account:address||storedAddress,inbox,async sync():Promise<string[]> {
    if(address && !process.env.QQ_MAIL_AUTH_CODE && !existsSync(credential)) return ['QQ_MAIL_AUTH_CODE 未设置，且没有 DPAPI 凭据'];
    const args=[join(import.meta.dirname,'..','scripts','qq-imap-sync.py'),'--credential',credential,'--inbox',inbox,'--state',join(root,'qq-imap-state.json')];
    if(address) args.push('--email',address);
    if(process.env.QQ_MAIL_SINCE) args.push('--since',process.env.QQ_MAIL_SINCE);
    try {
      const {stdout}=await exec(process.env.PI_SEARCH_PYTHON || 'C:/Program Files/Python312/python.exe',args,
        {timeout:45000,windowsHide:true,env:{...process.env,PYTHONUTF8:'1'},maxBuffer:1024*1024});
      const result=JSON.parse(stdout.trim());
      return result.ok ? [] : [String(result.error||'QQ IMAP 同步失败')];
    } catch(error) {
      const e=error as {stdout?:string;code?:unknown};
      try { const parsed=JSON.parse(e.stdout?.trim()||'{}');return [String(parsed.error||`QQ IMAP 失败 (${e.code??'spawn'})`)]; }
      catch { return [`QQ IMAP 失败 (${e.code??'spawn'})`]; }
    }
  }};
}
