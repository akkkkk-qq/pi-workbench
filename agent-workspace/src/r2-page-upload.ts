import {createHash,createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

export interface R2SigningCredentials {accessKeyId:string;secretAccessKey:string}

/** 复用 Windows 发布脚本的凭据来源和优先级，不复制密钥，也不记录其值。 */
export function r2PageConfiguration(agentDir:string) {
  const values:Record<string,string>={};
  for(const name of ['local-secrets.env','r2-upload.env']) {
    let source:string;
    try{source=readFileSync(join(agentDir,name),'utf8');}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw Error('R2 配置文件不可读');}
    for(const line of source.split(/\r?\n/)) {
      const match=line.trim().match(/^(R2_[A-Z_]+)\s*=\s*(.*)$/);
      if(!match)continue;
      const value=match[2]!.replace(/^(["'])(.*)\1$/,'$2').trim();
      if(value)values[match[1]!]=value;
    }
  }
  const names=['R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET','R2_PUBLIC_BASE'];
  for(const name of names)if(process.env[name])values[name]=process.env[name]!;
  if(names.some(name=>!values[name]))throw Error('R2 发布配置不完整');
  if(!/^[a-f0-9]{32}$/i.test(values.R2_ACCOUNT_ID!)||!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(values.R2_BUCKET!))throw Error('R2 账户或桶配置无效');
  const view=new URL(values.R2_PUBLIC_BASE!);
  if(view.protocol!=='https:'||view.username||view.password||view.search||view.hash)throw Error('R2 公开地址配置无效');
  return {
    uploadBaseUrl:`https://${values.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${values.R2_BUCKET}/`,
    viewBaseUrl:view.href.endsWith('/')?view.href:view.href+'/',
    r2:{accessKeyId:values.R2_ACCESS_KEY_ID!,secretAccessKey:values.R2_SECRET_ACCESS_KEY!},
  };
}

/** R2 的 S3 SigV4 条件上传；签名只发送给对象端点，不发送到公开阅读地址。 */
export function r2UploadHeaders(url:string,digest:string,credentials:R2SigningCredentials,now=new Date()):Record<string,string> {
  const target=new URL(url);
  if(target.protocol!=='https:'||!/^([a-f0-9]{32})\.r2\.cloudflarestorage\.com$/i.test(target.hostname)||target.search||target.hash||target.username||target.password)throw Error('R2 上传地址无效');
  const timestamp=now.toISOString().replace(/[:-]|\.\d{3}/g,''),date=timestamp.slice(0,8);
  const headers:Record<string,string>={
    'content-type':'text/html; charset=utf-8',host:target.host,'if-none-match':'*',
    'x-amz-content-sha256':digest,'x-amz-date':timestamp,
  };
  const names=Object.keys(headers).sort(),signed=names.join(';');
  const canonical=['PUT',target.pathname,'',names.map(name=>`${name}:${headers[name]}\n`).join(''),signed,digest].join('\n');
  const scope=`${date}/auto/s3/aws4_request`;
  const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
  const hmac=(key:string|Buffer,text:string)=>createHmac('sha256',key).update(text).digest();
  const key=hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`,date),'auto'),'s3'),'aws4_request');
  const signature=hmac(key,`AWS4-HMAC-SHA256\n${timestamp}\n${scope}\n${hash(canonical)}`).toString('hex');
  headers.authorization=`AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return headers;
}
