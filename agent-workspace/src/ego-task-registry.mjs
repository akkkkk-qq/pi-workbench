import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {dirname, isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {browserTaskFence} from './browser-task-fence.mjs';

const required=(value,name)=>{if(typeof value!=='string'||!value.trim()||value.length>512)throw Error(`${name} 无效。`);return value;};
/** 接管请求发出后至少等这么久，才把“已是 agent”当作可能已交还，避免刚发卡片就误唤醒。 */
const HANDOFF_RETURN_GRACE_MS=30_000;

// 仅登记本地归属与创建意图；不冒充 ego 的远端状态或业务验收收据。
export class EgoTaskRegistry {
  constructor(path) {
    if(!isAbsolute(path))throw Error('ego 登记数据库必须使用绝对路径。');
    mkdirSync(dirname(path),{recursive:true});
    this.db=new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS ego_task_bindings (
        task_id TEXT NOT NULL, run_id TEXT NOT NULL, owner_session_id TEXT NOT NULL,
        source_json TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('intent','bound','needs_reconciliation')),
        space_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(task_id,run_id)
      );`);
    const columns=new Set(this.db.prepare('PRAGMA table_info(ego_task_bindings)').all().map(c=>c.name));
    // 接回观察列：observed_* 保存最近一次 ownership；return_* 保存待发/已发接回事件；
    // handoff_at 由接管请求写入，只用于补上两次观察之间已完成交还的窗口。
    for(const [name,type] of [['space_name','TEXT'],['terminal_reason','TEXT'],['cleanup_state',"TEXT NOT NULL DEFAULT 'none'"],['cleanup_receipt_json','TEXT'],
      ['observed_ownership','TEXT'],['ownership_observed_at','TEXT'],['return_event_at','TEXT'],['return_event_id','TEXT'],['handoff_at','TEXT']]) {
      if(!columns.has(name))try {this.db.exec(`ALTER TABLE ego_task_bindings ADD COLUMN ${name} ${type}`);}
      catch(error){if(!this.db.prepare('PRAGMA table_info(ego_task_bindings)').all().some(c=>c.name===name))throw error;}
    }
    // ego 重启或空间关闭后会复用正整数 space_id；旧版列级 UNIQUE 会让已清扫空间永久占用编号，
    // 迁移为仅对未完成清扫记录生效的部分唯一索引，保留全部历史行与列。
    const hasLegacyUniqueSpaceId=this.db.prepare("PRAGMA index_list('ego_task_bindings')").all().some(idx=>{
      if(idx.origin!=='u'||!idx.unique)return false;
      const info=this.db.prepare(`PRAGMA index_info(${JSON.stringify(idx.name)})`).all();
      return info.length===1&&info[0].name==='space_id';
    });
    if(hasLegacyUniqueSpaceId) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`
          CREATE TABLE ego_task_bindings_v2 (
            task_id TEXT NOT NULL, run_id TEXT NOT NULL, owner_session_id TEXT NOT NULL,
            source_json TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
            state TEXT NOT NULL CHECK(state IN ('intent','bound','needs_reconciliation')),
            space_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            space_name TEXT, terminal_reason TEXT, cleanup_state TEXT NOT NULL DEFAULT 'none',
            cleanup_receipt_json TEXT, observed_ownership TEXT, ownership_observed_at TEXT,
            return_event_at TEXT, return_event_id TEXT, handoff_at TEXT,
            PRIMARY KEY(task_id,run_id)
          );
          INSERT INTO ego_task_bindings_v2(
            task_id,run_id,owner_session_id,source_json,token,state,space_id,created_at,updated_at,
            space_name,terminal_reason,cleanup_state,cleanup_receipt_json,observed_ownership,
            ownership_observed_at,return_event_at,return_event_id,handoff_at
          ) SELECT
            task_id,run_id,owner_session_id,source_json,token,state,space_id,created_at,updated_at,
            space_name,terminal_reason,cleanup_state,cleanup_receipt_json,observed_ownership,
            ownership_observed_at,return_event_at,return_event_id,handoff_at
          FROM ego_task_bindings;
          DROP TABLE ego_task_bindings;
          ALTER TABLE ego_task_bindings_v2 RENAME TO ego_task_bindings;
        `);
        this.db.exec('COMMIT');
      }catch(error){try{this.db.exec('ROLLBACK');}catch{}throw error;}
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ego_space_name ON ego_task_bindings(space_name) WHERE space_name IS NOT NULL');
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ego_active_space_id ON ego_task_bindings(space_id) WHERE space_id IS NOT NULL AND cleanup_state!='done'");
  }
  close(){this.db.close();}
  identity(identity) {
    required(identity.task_id,'task_id');required(identity.run_id,'run_id');
    required(identity.owner_session_id,'owner_session_id');
    const source=identity.source;
    if(source?.kind==='main') {
      if(identity.run_id!==identity.owner_session_id)throw Error('主会话登记必须绑定当前会话。');
    } else if(!['goal','delegation','legacy'].includes(source?.kind)||!isAbsolute(source.databasePath||'')) {
      throw Error('Worker 必须绑定可信任务数据库。');
    }
  }
  current(identity) {
    this.identity(identity);
    const row=this.db.prepare('SELECT * FROM ego_task_bindings WHERE task_id=? AND run_id=?').get(identity.task_id,identity.run_id);
    if(row && (row.owner_session_id!==identity.owner_session_id || row.source_json!==JSON.stringify(identity.source)))throw Error('ego 归属不一致，保留原登记。');
    return row||null;
  }
  assertActive(identity) {
    this.identity(identity);
    const current=this.current(identity);
    if(current?.terminal_reason||current?.cleanup_state!=='none'&&current?.cleanup_state)throw Error('ego 原任务已结束或正在清扫，禁止继续登记。');
    if(identity.source.kind!=='main') {
      const reason=browserTaskFence(identity.task_id,identity.run_id,identity.source);
      if(reason)throw Error(`ego 任务不可继续：${reason}`);
    }
  }
  reserve(identity) {
    this.assertActive(identity);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing=this.current(identity);
      if(existing){this.db.exec('COMMIT');return {binding:existing,mayCreate:false};}
      const now=new Date().toISOString();
      const token=randomUUID();
      this.db.prepare('INSERT INTO ego_task_bindings (task_id,run_id,owner_session_id,source_json,token,state,space_id,created_at,updated_at,space_name) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        identity.task_id,identity.run_id,identity.owner_session_id,JSON.stringify(identity.source),token,'intent',null,now,now,`work-pi-${token}`);
      const binding=this.current(identity);
      this.db.exec('COMMIT');return {binding,mayCreate:true};
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  list(){return this.db.prepare('SELECT * FROM ego_task_bindings').all();}
  end(identity,token) {
    const row=this.current(identity);
    if(identity.source.kind!=='main'||!row||row.token!==token)throw Error('只能结束当前主会话的原登记。');
    this.db.prepare("UPDATE ego_task_bindings SET terminal_reason='main_task_ended',updated_at=? WHERE token=?").run(new Date().toISOString(),token);
    return this.current(identity);
  }
  claimCleanup(token) {
    return this.db.prepare("UPDATE ego_task_bindings SET cleanup_state='intent',updated_at=? WHERE token=? AND cleanup_state='none'").run(new Date().toISOString(),token).changes===1;
  }
  cleanupResult(token,state,evidence) {
    if(!['none','done','unknown'].includes(state))throw Error('清扫状态无效。');
    this.db.prepare("UPDATE ego_task_bindings SET cleanup_state=?,cleanup_receipt_json=?,updated_at=? WHERE token=? AND cleanup_state='intent'").run(state,JSON.stringify(evidence||null),new Date().toISOString(),token);
  }
  observeAbsent(token) {
    this.db.prepare("UPDATE ego_task_bindings SET cleanup_state='done',cleanup_receipt_json=?,updated_at=? WHERE token=?").run(JSON.stringify({observation:'space_absent',finishConfirmed:false}),new Date().toISOString(),token);
  }
  bind(identity,token,spaceId) {
    this.assertActive(identity);
    const id=required(spaceId,'space_id');
    if(!/^[1-9]\d*$/.test(id))throw Error('space_id 必须是官方 TaskSpace 正整数编号。');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row=this.current(identity);
      if(!row||row.token!==token)throw Error('ego 创建意图不匹配。');
      if(row.space_id && row.space_id!==id)throw Error('同一执行不能改绑到另一 ego 空间。');
      // 未知创建可在核对原空间后补登记，绝不重新发放创建许可。
      this.db.prepare("UPDATE ego_task_bindings SET space_id=?,state='bound',updated_at=? WHERE token=?").run(id,new Date().toISOString(),token);
      const binding=this.current(identity);this.db.exec('COMMIT');return binding;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  /**
   * 当 ego 复用已消失旧空间的编号时，仅在官方 listTaskSpaces 同时证明：
   * 1) 目标编号当前唯一对应本次预留的 space_name；
   * 2) 占用该编号的旧记录拥有非空 space_name、处于未清扫状态且该旧名字已不在实时列表中；
   * 才将旧记录记为 space_absent（不伪造 finish 成功）并完成本次绑定。
   */
  reconcileRecycledSpace(identity,token,spaceId,liveSpaces) {
    this.assertActive(identity);
    const id=required(spaceId,'space_id');
    if(!/^[1-9]\d*$/.test(id))throw Error('space_id 必须是官方 TaskSpace 正整数编号。');
    if(!Array.isArray(liveSpaces))throw Error('缺少实时 ego 空间列表，拒绝解除编号冲突。');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row=this.current(identity);
      if(!row||row.token!==token)throw Error('ego 创建意图不匹配。');
      if(row.space_id && row.space_id!==id)throw Error('同一执行不能改绑到另一 ego 空间。');
      if(!row.space_name)throw Error('当前登记缺少唯一 space_name，无法核对编号复用。');
      const liveMatch=liveSpaces.filter(s=>String(s?.id)===id&&s?.name===row.space_name);
      if(liveMatch.length!==1)throw Error(`ego 编号 ${id} 在实时列表中不对应当前任务空间 ${row.space_name}。`);
      const conflicts=this.db.prepare("SELECT * FROM ego_task_bindings WHERE space_id=? AND cleanup_state!='done' AND token!=?").all(id,token);
      const now=new Date().toISOString();
      for(const conflict of conflicts) {
        if(conflict.cleanup_state!=='none'||!conflict.space_name||liveSpaces.some(s=>s?.name===conflict.space_name)) {
          throw Error(`ego 编号 ${id} 仍被未确认消失的旧登记占用（${conflict.task_id}）。`);
        }
        this.db.prepare("UPDATE ego_task_bindings SET cleanup_state='done',cleanup_receipt_json=?,updated_at=? WHERE token=? AND cleanup_state='none'")
          .run(JSON.stringify({observation:'space_absent',finishConfirmed:false,supersededBySpaceName:row.space_name}),now,conflict.token);
      }
      this.db.prepare("UPDATE ego_task_bindings SET space_id=?,state='bound',updated_at=? WHERE token=?").run(id,now,token);
      const binding=this.current(identity);this.db.exec('COMMIT');return binding;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  markUnknown(identity,token) {
    const row=this.current(identity);
    if(!row||row.token!==token)throw Error('ego 创建意图不匹配。');
    this.db.prepare("UPDATE ego_task_bindings SET state='needs_reconciliation',updated_at=? WHERE token=?").run(new Date().toISOString(),token);
    return this.current(identity);
  }
  /**
   * 记录一次 ownership 观察并判断是否形成接回。
   * 只有 agentDelegatedToUser -> agent 是自动接回；user 空间不自动唤醒或接管。
   * handoff_at 允许补上两次观察之间完成的 handoff+return，但需经过 30 秒宽限。
   * 该变化只作为唤醒线索，不证明用户授权、页面操作成功或业务验收通过。
   */
  observeOwnership(token,ownership,at) {
    required(token,'token');required(at,'at');
    if(typeof ownership!=='string'||!ownership.trim()||ownership.length>64)throw Error('ego ownership 无效。');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row=this.db.prepare('SELECT * FROM ego_task_bindings WHERE token=?').get(token);
      if(!row){this.db.exec('COMMIT');return null;}
      const previous=row.observed_ownership??null;
      let returnAt=row.return_event_at??null,returnEventId=row.return_event_id??null;
      const handoffAt=row.handoff_at??null;
      // 同一行只允许一个未发出的接回；若用户已把空间拿回去，作废待发事件。
      const handoffReturned=ownership==='agent'&&Boolean(handoffAt)&&
        (previous===null||previous==='agent'||previous==='agentDelegatedToUser')&&
        Date.parse(at)-Date.parse(handoffAt)>=HANDOFF_RETURN_GRACE_MS&&
        (!returnAt||returnAt<handoffAt);
      if(ownership==='agent'&&(previous==='agentDelegatedToUser'||handoffReturned)) {
        // 新一次交还：重置上一轮事件引用，返回待发时间。
        returnAt=at;returnEventId=null;
      }else if(ownership!=='agent'&&returnAt&&!returnEventId) {
        returnAt=null;
      }
      this.db.prepare('UPDATE ego_task_bindings SET observed_ownership=?,ownership_observed_at=?,return_event_at=?,return_event_id=?,updated_at=? WHERE token=?')
        .run(ownership,at,returnAt,returnEventId,at,token);
      this.db.exec('COMMIT');
      return {previous,returnAt:ownership==='agent'&&returnAt&&!returnEventId?returnAt:null};
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  /** 接回事件成功写入持久队列后，绑定本次事件；重复调用不会覆盖更新的接回。 */
  markReturnRaised(token,returnAt,eventId) {
    required(token,'token');required(returnAt,'return_at');required(eventId,'event_id');
    return this.db.prepare("UPDATE ego_task_bindings SET return_event_id=?,updated_at=? WHERE token=? AND return_event_at=? AND return_event_id IS NULL")
      .run(eventId,new Date().toISOString(),token,returnAt).changes===1;
  }
  /** 接管请求发出时记录时间，只用于观察提醒；不改变 ownership 或任务状态。 */
  markHandoff(token,at) {
    required(token,'token');required(at,'at');
    this.db.prepare("UPDATE ego_task_bindings SET handoff_at=?,updated_at=? WHERE token=? AND cleanup_state='none' AND terminal_reason IS NULL")
      .run(at,at,token);
  }
}
