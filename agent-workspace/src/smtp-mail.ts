import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { MailSendReceipt, OutgoingMail } from './mail.ts';

const exec=promisify(execFile);

/** Generic custom-domain SMTP adapter. Disabled unless every required setting is present. */
export function smtpMailConfig() {
  const host=process.env.PI_AGENT_SMTP_HOST?.trim();
  const user=process.env.PI_AGENT_SMTP_USER?.trim();
  const password=process.env.PI_AGENT_SMTP_PASSWORD;
  const from=process.env.PI_AGENT_SMTP_FROM?.trim();
  if(!host || !user || !password || !from) return {configured:false as const,sendMail:undefined};
  const port=process.env.PI_AGENT_SMTP_PORT?.trim()||'465';
  return {configured:true as const,async sendMail(mail:OutgoingMail):Promise<MailSendReceipt> {
    const payload=JSON.stringify({...mail,from});
    try {
      const {stdout}=await exec(process.env.PI_SEARCH_PYTHON||'C:/Program Files/Python312/python.exe',
        [join(import.meta.dirname,'..','scripts','smtp-send.py'),'--host',host,'--port',port,'--user',user],
        {timeout:45000,windowsHide:true,env:{...process.env,PYTHONUTF8:'1',PI_AGENT_SMTP_PAYLOAD:payload},maxBuffer:1024*1024});
      const result=JSON.parse(stdout.trim()) as {ok?:boolean;provider?:string;messageId?:string;requestId?:string;error?:string};
      if(!result.ok || !result.messageId) throw Error(result.error||'SMTP 发送结果未知');
      return {provider:result.provider||`smtp:${host}`,messageId:result.messageId,requestId:result.requestId};
    } catch(error) {
      throw Error(error instanceof Error?error.message:'SMTP 发送结果未知');
    }
  }};
}
