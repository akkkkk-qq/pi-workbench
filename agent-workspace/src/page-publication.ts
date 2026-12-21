import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,mkdirSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {DeliveryNotSentError} from './delivery-contract.mjs';
import {mobileHtmlProblem} from './mobile-report.mjs';
import type {ArtifactEvidence,DeliveryProtocol} from './delivery-protocol.ts';
import {r2PageConfiguration,r2UploadHeaders,type R2SigningCredentials} from './r2-page-upload.ts';

export interface PageDelivery {destination:string;visibility:'private'|'public'}
export interface PageDestination extends PageDelivery {
  authorized:true;uploadBaseUrl:string;viewBaseUrl:string;bearerToken?:string;readBearerToken?:string;
  transport?:'r2';r2?:R2SigningCredentials;
}
export interface PagePublication {
  id:string;goal_id:string;run_id:string;sha256:string;size:number;destination:string;visibility:string;
  object_key:string;url:string;upload_url:string;state:'intent'|'unknown'|'failed'|'published'|'verified';error:string|null;
  verification_id?:string;
}

/** 同一交付数据库、同一事务；只登记首次通过回读核验的当前公开发布。 */
export type RecordPagePublication = (db: DatabaseSync, publication: PagePublication & { verification_id: string }, title: string) => void;

const httpsBase=(text:string)=>{const url=new URL(text);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw Error('页面渠道须使用无凭据、无查询参数的 HTTPS 基础地址');return url.href.endsWith('/')?url.href:url.href+'/';};

/** 只使用本地明确授权的渠道，不从环境猜测账号，也不输出凭据。 */
export function pageDestination(agentDir:string,target:PageDelivery):PageDestination {
  let config:{destinations?:PageDestination[]};
  try{config=JSON.parse(readFileSync(join(agentDir,'page-publishing.json'),'utf8'));}
  catch{throw new DeliveryNotSentError('页面发布渠道未配置；可先选择 HTML 附件交付','page_config');}
  const found=config.destinations?.find(row=>row.destination===target.destination&&row.authorized===true&&row.visibility===target.visibility);
  if(!found)throw new DeliveryNotSentError('页面目的地或访问范围未获本地配置授权','page_target');
  try{
    if(found.transport==='r2') {
      // 现有 R2_PUBLIC_BASE 是公开渠道，不能把其链接伪装成私密交付。
      if(found.visibility!=='public')throw Error('R2 公开地址不支持 private');
      return {...found,bearerToken:undefined,readBearerToken:undefined,...r2PageConfiguration(agentDir)};
    }
    return {...found,uploadBaseUrl:httpsBase(found.uploadBaseUrl),viewBaseUrl:httpsBase(found.viewBaseUrl)};
  }
  catch{throw new DeliveryNotSentError('页面渠道地址配置无效','page_config');}
}

/** 发布与消息送达分开记账。未知 PUT 只对同一内容地址 GET 对账，不自动再次上传。 */
export class PagePublications {
  readonly db:DatabaseSync;
  constructor(path:string,readonly send:typeof fetch=fetch,readonly recordPublication?:RecordPagePublication) {
    if(path!==':memory:')mkdirSync(dirname(path),{recursive:true});
    this.db=new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS page_publications(
      id TEXT PRIMARY KEY,goal_id TEXT NOT NULL,run_id TEXT NOT NULL,sha256 TEXT NOT NULL,size INTEGER NOT NULL,
      destination TEXT NOT NULL,visibility TEXT NOT NULL,object_key TEXT NOT NULL,url TEXT NOT NULL,upload_url TEXT NOT NULL,
      state TEXT NOT NULL,error TEXT,UNIQUE(goal_id,run_id));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS page_verifications (
      id TEXT PRIMARY KEY,publication_id TEXT NOT NULL,sha256 TEXT NOT NULL,size INTEGER NOT NULL,url TEXT NOT NULL,checked_at INTEGER NOT NULL);`);
  }
  close(){this.db.close();}
  get(goalId:string,runId:string):PagePublication|undefined {return this.db.prepare('SELECT * FROM page_publications WHERE goal_id=? AND run_id=?').get(goalId,runId) as unknown as PagePublication|undefined;}
  private state(id:string,state:PagePublication['state'],error:string|null=null) {
    // 迟到上传回执不能覆盖另一个核对者已取得的相同字节证明。
    this.db.prepare(`UPDATE page_publications SET state=?,error=? WHERE id=? ${state==='verified'?'':"AND state<>'verified'"}`).run(state,error,id);
  }
  async ensure(
    protocol:DeliveryProtocol,
    goalId:string,
    runId:string,
    artifact:ArtifactEvidence,
    target:PageDestination,
    retryKnownUnpublished=false,
    options?: { skipArtifactCheck?: boolean },
  ):Promise<PagePublication> {
    const goal=protocol.getGoal(goalId);
    if(goal.status!=='accepted'||goal.activeRunId!==runId||goal.pageDelivery?.destination!==target.destination||goal.pageDelivery.visibility!==target.visibility)throw new DeliveryNotSentError('只发布当前已验收运行及其明确渠道','page_not_accepted');
    // 独立调用时执行非阻塞异步产物与源码快照核验；由 deliverGoal 刚校验过的同次调用可跳过重复全仓扫描。
    if(!options?.skipArtifactCheck)await protocol.assertArtifactsAsync(goalId);
    const declared=protocol.getActiveRunEvidence(goalId).artifacts.filter(a=>a.path===artifact.path&&a.sha256===artifact.sha256&&a.size===artifact.size);
    if(declared.length!==1)throw new DeliveryNotSentError('发布文件不在当前验收证据中','page_artifact');
    const bytes=await readFile(artifact.path),digest=createHash('sha256').update(bytes).digest('hex');
    if(bytes.length!==artifact.size||digest!==artifact.sha256||!bytes.length||bytes.length>20_000_000||mobileHtmlProblem(bytes))throw new DeliveryNotSentError('页面与已验收 HTML 不一致或不适合手机阅读','page_artifact');
    if(!/^[a-zA-Z0-9_-]+$/.test(goalId)||!/^[a-zA-Z0-9_-]+$/.test(runId)||target.authorized!==true)throw new DeliveryNotSentError('页面身份或渠道授权无效','page_identity');
    const key=`${goalId}/${runId}/${digest}.html`,url=new URL(key,httpsBase(target.viewBaseUrl)).href,uploadUrl=new URL(key,httpsBase(target.uploadBaseUrl)).href;
    const id=`${goalId}:${runId}:${digest}`;
    let upload=false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior=this.get(goalId,runId);
      if(prior) {
        if(prior.sha256!==digest||prior.size!==bytes.length||prior.destination!==target.destination||prior.visibility!==target.visibility||prior.url!==url||prior.upload_url!==uploadUrl)throw new DeliveryNotSentError('当前运行的发布身份已固定，不能改写为另一版本或渠道','page_conflict');
        if(prior.state==='failed'&&retryKnownUnpublished){this.state(prior.id,'intent');upload=true;}
      } else {
        this.db.prepare("INSERT INTO page_publications VALUES(?,?,?,?,?,?,?,?,?,?,'intent',NULL)").run(id,goalId,runId,digest,bytes.length,target.destination,target.visibility,key,url,uploadUrl);upload=true;
      }
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
    if(upload) {
      let response:Response;
      try {
        const headers=target.transport==='r2'&&target.r2?r2UploadHeaders(uploadUrl,digest,target.r2):{'Content-Type':'text/html; charset=utf-8','If-None-Match':'*',...(target.bearerToken?{Authorization:`Bearer ${target.bearerToken}`}:{})};
        response=await this.send(uploadUrl,{method:'PUT',headers,body:bytes,redirect:'error',signal:AbortSignal.timeout(30_000)});
      }catch{this.state(id,'unknown','上传回执未知，仅核对同一内容地址');throw new DeliveryNotSentError('页面上传回执未知；尚未发送 Telegram 链接，不重传原请求','page_upload_unknown');}
      if(!response.ok&&![409,412].includes(response.status)) {
        // 明确拒绝才允许人工重试。服务端错误可能发生在写入之后，保留未知。
        const known=response.status>=400&&response.status<500;
        this.state(id,known?'failed':'unknown',`发布响应 HTTP ${response.status}`);
        throw new DeliveryNotSentError(known?'页面渠道明确拒绝发布':'页面渠道发布结果未知','page_upload');
      }
      this.state(id,'published');
    }
    const row=this.get(goalId,runId)!;
    // 包括 verified：发链接前重新检查内容，避免地址被替换后沿用旧证明。
    let response:Response;
    try{response=await this.send(url,{method:'GET',headers:target.readBearerToken?{Authorization:`Bearer ${target.readBearerToken}`}:{},redirect:'error',signal:AbortSignal.timeout(30_000)});}
    catch{throw new DeliveryNotSentError('页面可访问性尚未核对；不发送链接','page_unverified');}
    if(!response.ok)throw new DeliveryNotSentError(`页面尚不可访问（HTTP ${response.status}）；不重复上传`,'page_unverified');
    if(!response.headers.get('content-type')?.toLowerCase().includes('text/html'))throw new DeliveryNotSentError('页面响应不是 HTML；不发送链接','page_unverified');
    const reader=response.body?.getReader();if(!reader)throw new DeliveryNotSentError('页面缺少响应正文','page_unverified');
    const hash=createHash('sha256');let size=0;
    try {while(true){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>artifact.size){await reader.cancel();break;}hash.update(part.value);}}
    catch{throw new DeliveryNotSentError('页面读取未完成；保留发布记录','page_unverified');}
    if(size!==artifact.size||hash.digest('hex')!==digest) {
      this.db.prepare("UPDATE page_publications SET state='published',error='线上字节不匹配' WHERE id=?").run(row.id);
      throw new DeliveryNotSentError('线上页面不对应已验收字节；不发送链接','page_mismatch');
    }
    // 核验证据与首条待上报记录同事务提交，避免进程在两次写入之间退出而丢失事件。
    const publication = { ...row, state: 'verified' as const, error: null, verification_id: randomUUID() };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const firstPublicProof = this.recordPublication && row.visibility === 'public' && !this.db.prepare(
        'SELECT 1 FROM page_verifications WHERE publication_id=? LIMIT 1',
      ).get(row.id);
      this.db.prepare('INSERT INTO page_verifications VALUES(?,?,?,?,?,?)').run(publication.verification_id,row.id,digest,size,url,Date.now());
      this.state(row.id,'verified');
      if (firstPublicProof) {
        // 回读期间若已取消或换 run，不为迟到结果登记新的自动上报；独立回读证明仍保留。
        const current = this.db.prepare("SELECT title FROM delivery_goals WHERE id=? AND active_run_id=? AND status='accepted'").get(goalId,runId);
        if (current) this.recordPublication!(this.db, publication, String(current.title));
      }
      this.db.exec('COMMIT');
      return publication;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
