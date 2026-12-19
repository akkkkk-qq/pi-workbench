// Windows 异常恢复仅管理受管 Pi 进程；任务接续仍由原 goal/run 协议核对。
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,realpathSync,statSync,openSync,readSync,closeSync} from 'node:fs';
import {isAbsolute,join,relative,sep} from 'node:path';
import {systemProcessProbe,observeProcessIdentity,provedGone} from './process-identity.ts';
import {writeJsonAtomic} from './pi-control-files.mjs';

export class PiCrashRecovery {
  constructor(controlDir,{budget=3,backoffMs=2000,reset=false,probe=systemProcessProbe(),statusPath}={}) {
    if(!Number.isInteger(budget)||budget<1||budget>5||!Number.isInteger(backoffMs)||backoffMs<10||backoffMs>60000)throw Error('异常恢复预算或退避参数无效');
    this.controlDir=controlDir;this.budget=budget;this.backoffMs=backoffMs;this.probe=probe;
    this.statusPath=statusPath??join(controlDir,'crash-recovery-status.json');
    const observed=probe.inspect(process.pid);if(!observed.exists||!observed.creationTime)throw Error('监督器缺少可核对的出生身份');
    this.owner={pid:process.pid,creationTime:observed.creationTime};
    this.db=new DatabaseSync(join(controlDir,'crash-recovery.db'));
    this.db.exec(`PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS crash_recovery (
      id INTEGER PRIMARY KEY CHECK(id=1),owner_json TEXT,child_json TEXT,attempts INTEGER NOT NULL DEFAULT 0,
      stopped INTEGER NOT NULL DEFAULT 0,attention TEXT,recovery_json TEXT);`);
    if(!this.db.prepare('PRAGMA table_info(crash_recovery)').all().some(c=>c.name==='launch_json'))this.db.exec('ALTER TABLE crash_recovery ADD COLUMN launch_json TEXT');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior=this.db.prepare('SELECT * FROM crash_recovery WHERE id=1').get();
      for(const key of ['owner_json','child_json'])if(prior?.[key]) {
        if(!provedGone(observeProcessIdentity(JSON.parse(prior[key]),probe)))throw Error('已有监督器或其 Pi 仍存活/身份未知，拒绝重复启动守护');
      }
      if(prior?.launch_json)throw Error('上次 Pi 启动结果未知，保留启动意图；显式重置也不能重放');
      if(prior?.stopped&&!reset)throw Error('异常守护已主动停止，需显式启动重置');
      this.db.prepare('INSERT OR IGNORE INTO crash_recovery(id) VALUES(1)').run();
      this.db.prepare('UPDATE crash_recovery SET owner_json=?,child_json=NULL WHERE id=1').run(JSON.stringify(this.owner));
      if(reset)this.db.exec('UPDATE crash_recovery SET attempts=0,stopped=0,attention=NULL,recovery_json=NULL WHERE id=1');
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');this.db.close();throw error;}
    this.report('watching');
  }
  record(){return this.db.prepare('SELECT * FROM crash_recovery WHERE id=1').get();}
  beginLaunch(instanceId) {
    if(this.record().stopped)throw Error('守护已主动停止，禁止拉起新 Pi');
    if(this.record().launch_json||this.record().child_json)throw Error('已有待核对启动或存活子实例');
    const token=randomUUID();
    this.db.prepare('UPDATE crash_recovery SET launch_json=? WHERE id=1').run(JSON.stringify({token,instanceId,preparedAt:Date.now()}));
    this.report('launching');return token;
  }
  launchFailed(token) {
    const intent=this.record().launch_json;
    if(intent&&JSON.parse(intent).token===token)this.db.exec('UPDATE crash_recovery SET launch_json=NULL WHERE id=1');
  }
  bind(pid,token) {
    const observed=this.probe.inspect(pid);
    if(!observed.exists||!observed.creationTime)throw Error('Pi 出生身份无法核对，不进行自动恢复');
    const intent=this.record().launch_json;
    if(token&&(!intent||JSON.parse(intent).token!==token))throw Error('Pi 出生身份不属于当前启动意图');
    this.db.prepare('UPDATE crash_recovery SET child_json=?,launch_json=NULL WHERE id=1').run(JSON.stringify({pid,creationTime:observed.creationTime}));
  }
  exited(pid,token) {
    const child=this.record().child_json;
    if(child&&JSON.parse(child).pid!==pid)throw Error('退出事件与当前受管 Pi 身份不一致');
    const intent=this.record().launch_json;
    if(intent&&JSON.parse(intent).token!==token)throw Error('退出证据不属于未知启动意图');
    this.db.exec('UPDATE crash_recovery SET child_json=NULL,launch_json=NULL WHERE id=1');
  }
  stop(reason) {this.db.prepare('UPDATE crash_recovery SET stopped=1,attention=? WHERE id=1').run(reason);this.report('stopped');}
  attention(reason) {this.db.prepare('UPDATE crash_recovery SET attention=? WHERE id=1').run(reason);this.report('needs_attention');}
  prepare(evidence,session) {
    const row=this.record();
    if(row.stopped)throw Error('异常守护已主动停止');
    if(row.attempts>=this.budget)throw Error('异常恢复已达到持久预算上限，不循环重启');
    const attempt=Number(row.attempts)+1;
    this.db.prepare('UPDATE crash_recovery SET attempts=?,recovery_json=?,attention=NULL WHERE id=1').run(attempt,JSON.stringify({attempt,evidence,session}));
    this.report('backoff');return {attempt,delayMs:Math.min(60000,this.backoffMs*2**(attempt-1))};
  }
  ready() {this.db.exec('UPDATE crash_recovery SET attention=NULL WHERE id=1');this.report('ready');}
  report(status) {
    const row=this.record();
    const snapshot={schemaVersion:1,status,supervisor:this.owner,child:row.child_json?JSON.parse(row.child_json):null,launch:row.launch_json?JSON.parse(row.launch_json):null,attempts:row.attempts,budget:this.budget,stopped:Boolean(row.stopped),reason:row.attention,updatedAt:new Date().toISOString()};
    for(let attempt=0;attempt<2;attempt++) {
      try {writeJsonAtomic(this.statusPath,snapshot);return;}
      catch(error) {
        try {process.stderr.write(`[pi-crash-recovery] 状态 JSON 发布失败 status=${status} path=${this.statusPath}: ${String(error)}\n`);}catch{}
        if(!['EPERM','EACCES','EBUSY'].includes(error?.code))return;
      }
    }
  }
  close() {this.db.prepare('UPDATE crash_recovery SET owner_json=NULL WHERE id=1 AND owner_json=?').run(JSON.stringify(this.owner));this.db.close();}
}

/** 仅从刚退出的准确实例记录恢复，不扫描或猜测最近会话。 */
export function crashSession(controlDir,record) {
  const path=join(controlDir,'instances',`${record.instanceId}.json`);
  const entry=JSON.parse(readFileSync(path,'utf8'));
  if(entry.instanceId!==record.instanceId||entry.pid!==record.pid||entry.role!=='main'||!Number.isFinite(entry.startedAtMs)||entry.startedAtMs<record.spawnedAtMs-2000)throw Error('原 Pi 实例登记缺失或身份不符');
  const session=entry.session;
  if(!session?.sessionId||!isAbsolute(session.sessionFile??'')||!isAbsolute(session.sessionDir??'')||!existsSync(session.sessionFile)||!statSync(session.sessionFile).isFile())throw Error('原会话文件证据不足');
  const file=realpathSync(session.sessionFile),dir=realpathSync(session.sessionDir),offset=relative(dir,file);
  if(isAbsolute(offset)||offset==='..'||offset.startsWith('..'+sep))throw Error('会话文件不属于原会话目录');
  const fd=openSync(file,'r');let first;
  try {const header=Buffer.alloc(65536),size=readSync(fd,header,0,header.length,0),text=header.toString('utf8',0,size),end=text.indexOf('\n');
    if(end<0&&size===header.length)throw Error('会话文件头过长，不能核对');
    first=JSON.parse((end<0?text:text.slice(0,end)).trim());
  }finally{closeSync(fd);}
  if(first.type!=='session'||first.id!==session.sessionId)throw Error('原会话文件头与登记不一致');
  return {...session,sessionFile:file,sessionDir:dir};
}
