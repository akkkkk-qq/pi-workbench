import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalPath, canonicalPendingPath, samePath } from './fs-paths.mjs';

export interface TaskWorkspace {
  goalId: string; source: string; repository: string; baseline: string;
  branch: string; root: string; cwd: string; state: 'intent' | 'ready' | 'archived';
  kind?: 'git' | 'directory';
  gitCommonDir?: string;
}
export type GitCommand = (cwd: string, args: string[]) => string;
export const runGit: GitCommand = (cwd, args) => {
  const env = { ...process.env };
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR']) delete env[key];
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 30_000, env, stdio: ['ignore','pipe','pipe'],
  }).trim();
};
/** 无副作用地核对源目录与基线；在固定任务包之前调用，失败后仍可补 base_ref。 */
export function inspectTaskSource(source: string, baseline?: string, git: GitCommand = runGit) {
  if (!isAbsolute(source)) throw Error('workspace 必须是绝对项目路径');
  if (baseline?.startsWith('-')) throw Error('base_ref 不能作为 Git 选项');
  // 先展开 8.3 短名等 Windows 别名，Git 返回的长路径才能与本进程比较。
  const original = canonicalPath(source);
  let repository: string;
  try { repository = canonicalPath(git(original, ['rev-parse','--show-toplevel'])); }
  catch (error) {
    if (!/not a git repository/i.test(String((error as {stderr?: unknown}).stderr ?? error))) throw error;
    if (baseline) throw Error('非 Git 项目不能指定 Git 基线');
    return {original, repository: '', commit: '', offset: '', dirty: ''};
  }
  const dirty = git(repository, ['status','--porcelain','--untracked-files=normal']);
  if (dirty && !baseline) throw Error('项目有未提交修改，隔离基线待确定；明确 base_ref 后仅使用该提交，不自动包含未提交内容');
  const commit = git(repository, ['rev-parse','--verify',`${baseline || 'HEAD'}^{commit}`]);
  const offset = relative(repository, original);
  if (offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset)) throw Error('项目目录不属于已核对的仓库');
  return {original, repository, commit, offset, dirty};
}

/** 只负责 Git 工作目录与创建证据；不推断 Worker 退出、验收通过或分支已合并。 */
export class TaskWorkspaces {
  constructor(readonly stateRoot: string, readonly git: GitCommand = runGit) {}
  private open() {
    mkdirSync(this.stateRoot, { recursive: true });
    const db = new DatabaseSync(join(this.stateRoot, 'workspace-registry.db'));
    db.exec(`PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS task_workspaces (
      goal_id TEXT PRIMARY KEY, source TEXT NOT NULL, record_json TEXT NOT NULL);`);
    return db;
  }
  get(goalId: string): TaskWorkspace | undefined {
    if (!existsSync(join(this.stateRoot, 'workspace-registry.db'))) return;
    const db = this.open();
    try {
      const row = db.prepare('SELECT record_json FROM task_workspaces WHERE goal_id=?').get(goalId);
      return row ? JSON.parse(String(row.record_json)) : undefined;
    } finally { db.close(); }
  }
  prepare(goalId: string, source: string, baseline?: string, existingWorktree = false): string {
    if (baseline?.startsWith('-')) throw Error('base_ref 不能作为 Git 选项');
    if (!/^[a-zA-Z0-9_-]+$/.test(goalId) || !isAbsolute(source)) throw Error('隔离目录需要有效目标 ID 和绝对项目路径');
    const original = canonicalPath(source);
    const prior = this.get(goalId);
    if (prior) {
      if (prior.state === 'archived') throw Error('任务工作区已归档，不能重新启动');
      if (!samePath(original, prior.source) && !samePath(original, prior.cwd)) throw Error('目标已绑定其他工作目录，不能覆盖');
      if (baseline && this.git(prior.repository, ['rev-parse','--verify',`${baseline}^{commit}`]) !== prior.baseline) throw Error('目标的隔离基线已固定，不能覆盖');
      return this.reconcile(prior).cwd;
    }
    const {repository, commit, offset, dirty} = inspectTaskSource(original, baseline, this.git);
    if (!repository) {
      this.reserve({goalId,source:original,repository:'',baseline:'',branch:'',root:original,cwd:original,state:'ready',kind:'directory'});
      return original;
    }
    if(existingWorktree) {
      if(dirty)throw Error('复用专属 worktree 必须干净；base_ref 不能排除该目录已有的未提交修改');
      const common=canonicalPath(this.git(repository,['rev-parse','--path-format=absolute','--git-common-dir']));
      const gitDir=canonicalPath(this.git(repository,['rev-parse','--absolute-git-dir']));
      if(samePath(common,gitDir))throw Error('常驻代码执行者必须先在专属 Git worktree 启动；原 checkout 不可作为隔离目录');
      if(this.git(repository,['rev-parse','HEAD'])!==commit)throw Error('专属 worktree 当前提交与所选基线不符');
      const branch=this.git(repository,['branch','--show-current']);
      if(!branch)throw Error('专属 worktree 必须有可核对分支');
      const record:TaskWorkspace={goalId,source:original,repository,baseline:commit,branch,root:repository,cwd:original,state:'ready',gitCommonDir:common};
      this.reserve(record);return this.reconcile(record).cwd;
    }
    // 隔离目录尚未创建：展开状态目录里已有的短名，保证之后与 Git 记录的路径一致。
    const root = canonicalPendingPath(join(this.stateRoot, 'worktrees', goalId));
    if (samePath(root, repository) || !relative(repository, root).startsWith('..')) {
      // 状态目录允许位于被忽略的运行目录，Git 不会递归复制它；已有目标必须仍为独占路径。
      if (existsSync(root)) throw Error('隔离目标目录已存在，必须先核对归属');
    }
    const record: TaskWorkspace = {goalId, source: original, repository, baseline: commit,
      branch: `codex/task-${goalId}`, root, cwd: join(root, offset), state:'intent',
      gitCommonDir:canonicalPath(this.git(repository,['rev-parse','--path-format=absolute','--git-common-dir']))};
    this.reserve(record);
    mkdirSync(join(this.stateRoot, 'worktrees'), {recursive:true});
    // 先持久化意图。失败可能发生在 Git 已创建之后，后续调用只能核对已有目录。
    this.git(repository, ['worktree','add','-b',record.branch,root,commit]);
    return this.reconcile(record).cwd;
  }
  private reserve(record: TaskWorkspace) {
    const db = this.open();
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const row of db.prepare('SELECT record_json FROM task_workspaces').all()) {
        const other:TaskWorkspace=JSON.parse(String(row.record_json));
        if(other.state==='archived')continue;
        const a=canonicalPendingPath(record.root).toLowerCase(),b=canonicalPendingPath(other.root).toLowerCase();
        if(a===b||a.startsWith(b+sep)||b.startsWith(a+sep))throw Error(`目录已被任务 ${other.goalId} 占用，须核对退出与结果后显式归档`);
      }
      const inserted = db.prepare('INSERT OR IGNORE INTO task_workspaces VALUES(?,?,?)')
        .run(record.goalId, record.source, JSON.stringify(record)).changes;
      if (!inserted) throw Error('隔离创建已被其他实例领取，请对账，不重复创建');
      db.exec('COMMIT');
    } catch(error) { db.exec('ROLLBACK');throw error; } finally { db.close(); }
  }
  /** 仅归档登记，不删除分支、文件或历史；调用者必须先核对协议终态。 */
  archive(goalId:string, goals:{getGoal(id:string):{status:string;delivery:unknown};executionOwned(id:string):boolean}) {
    const goal=goals.getGoal(goalId);
    if(goals.executionOwned(goalId)||!(goal.status==='cancelled'||goal.status==='delivered'&&goal.delivery))throw Error('仅可归档已确认取消或真实交付且无执行租约的任务');
    const record=this.get(goalId);if(!record)throw Error('没有受管工作区');
    const db=this.open();
    try {db.prepare('UPDATE task_workspaces SET record_json=? WHERE goal_id=?').run(JSON.stringify({...record,state:'archived'}),goalId);}
    finally{db.close();}
    return {...record,state:'archived' as const};
  }
  private reconcile(record: TaskWorkspace): TaskWorkspace {
    if (!existsSync(record.root) || !existsSync(record.cwd)) throw Error('隔离创建结果未知或目录缺失，保留意图，不自动重建');
    if(record.kind==='directory') {
      if(!samePath(record.cwd,record.root))throw Error('任务目录身份改变，不能启动执行者');
      return record;
    }
    const registered = this.git(record.repository, ['worktree','list','--porcelain']);
    const block = registered.split(/\r?\n\r?\n/).find(part => {
      const path = part.split(/\r?\n/).find(line => line.startsWith('worktree '))?.slice(9);
      return path && samePath(path, record.root);
    });
    if (!block || !block.split(/\r?\n/).includes(`branch refs/heads/${record.branch}`) ||
      !record.gitCommonDir || !samePath(canonicalPath(this.git(record.root,['rev-parse','--path-format=absolute','--git-common-dir'])),record.gitCommonDir) ||
      !samePath(canonicalPath(this.git(record.root,['rev-parse','--path-format=absolute','--git-common-dir'])),
        canonicalPath(this.git(record.repository,['rev-parse','--path-format=absolute','--git-common-dir']))) ||
      this.git(record.root,['branch','--show-current']) !== record.branch ||
      !samePath(canonicalPath(this.git(record.root,['rev-parse','--show-toplevel'])),record.root)) {
      throw Error('隔离目录身份不匹配，不能启动执行者');
    }
    if (record.state === 'intent' && this.git(record.root,['rev-parse','HEAD']) !== record.baseline) throw Error('创建期间基线发生变化，需人工核对');
    const ready = {...record,state:'ready' as const};
    const db = this.open();
    try { db.prepare('UPDATE task_workspaces SET record_json=? WHERE goal_id=?').run(JSON.stringify(ready),record.goalId); }
    finally { db.close(); }
    return ready;
  }
}
