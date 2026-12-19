import type { DatabaseSync } from 'node:sqlite';

/** 初始化交付协议的 SQLite 表结构并执行幂等列迁移（由 DeliveryProtocol 构造函数调用）。 */
export function initDeliverySchema(db: DatabaseSync, transaction: <T>(operation: () => T) => T): void {
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("CREATE TABLE IF NOT EXISTS execution_capacity_releases(run_id TEXT PRIMARY KEY,goal_id TEXT NOT NULL,proof_json TEXT NOT NULL)");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_goals (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      instruction TEXT NOT NULL,
      acceptance_json TEXT NOT NULL,
      status TEXT NOT NULL,
      active_run_id TEXT,
      rework_count INTEGER NOT NULL DEFAULT 0,
      max_reworks INTEGER NOT NULL DEFAULT 2,
      dispatch_mode TEXT NOT NULL DEFAULT 'finite',
      delivery_file_name TEXT,
      verification_json TEXT,
      delivery_json TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS delivery_runs (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES delivery_goals(id),
      agent TEXT NOT NULL,
      workspace TEXT,
      status TEXT NOT NULL,
      baseline_json TEXT NOT NULL,
      evidence_json TEXT,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS delivery_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id TEXT NOT NULL REFERENCES delivery_goals(id),
      run_id TEXT,
      type TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS delivery_execution_policy (
      id INTEGER PRIMARY KEY CHECK(id=1),
      max_concurrent INTEGER NOT NULL CHECK(typeof(max_concurrent)='integer' AND max_concurrent BETWEEN 1 AND 16));
    INSERT OR IGNORE INTO delivery_execution_policy(id,max_concurrent) VALUES(1,2);
    CREATE TABLE IF NOT EXISTS delivery_execution_queue (
      goal_id TEXT PRIMARY KEY,workspace TEXT NOT NULL,timeout_ms INTEGER NOT NULL,
      mode TEXT NOT NULL,run_id TEXT,created_at INTEGER NOT NULL);
    -- 任务文件是主 Agent 派活前的自包含任务包；同一 task_id + 同一份内容只对应一个目标。
    CREATE TABLE IF NOT EXISTS delivery_task_files (
      task_id TEXT PRIMARY KEY,goal_id TEXT NOT NULL UNIQUE REFERENCES delivery_goals(id),
      spec_json TEXT NOT NULL,spec_hash TEXT NOT NULL,source_path TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  `);
  transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS background_information_answers (
      answer_key TEXT PRIMARY KEY,goal_id TEXT NOT NULL,note TEXT NOT NULL,
      source_kind TEXT,run_id TEXT,criterion_id TEXT);`);
    const informationColumns = db.prepare('PRAGMA table_info(background_information_answers)').all();
    for (const column of ['source_kind', 'run_id', 'criterion_id']) {
      if (!informationColumns.some(c => c.name === column)) db.exec(`ALTER TABLE background_information_answers ADD COLUMN ${column} TEXT`);
    }
  });
  transaction(() => {
    const columns = db.prepare('PRAGMA table_info(delivery_execution_queue)').all();
    if (!columns.some(c => c.name === 'error')) db.exec('ALTER TABLE delivery_execution_queue ADD COLUMN error TEXT');
    if (!columns.some(c => c.name === 'run_prompt')) db.exec('ALTER TABLE delivery_execution_queue ADD COLUMN run_prompt TEXT');
  });
  const columns = db.prepare('PRAGMA table_info(delivery_runs)').all() as Array<{ name: string }>;
  if (!columns.some(c => c.name === 'review_attempt')) db.exec('ALTER TABLE delivery_runs ADD COLUMN review_attempt INTEGER NOT NULL DEFAULT 0');
  const goalColumns = db.prepare('PRAGMA table_info(delivery_goals)').all() as Array<{ name: string }>;
  // 旧目标读作 finite；新目标由创建参数写入，不能靠全局开关中途切换。
  if (!goalColumns.some(c => c.name === 'dispatch_mode')) db.exec("ALTER TABLE delivery_goals ADD COLUMN dispatch_mode TEXT NOT NULL DEFAULT 'finite'");
  if (!goalColumns.some(c => c.name === 'worker_launch_json')) db.exec('ALTER TABLE delivery_goals ADD COLUMN worker_launch_json TEXT');
  if (!goalColumns.some(c => c.name === 'delivery_file_name')) db.exec('ALTER TABLE delivery_goals ADD COLUMN delivery_file_name TEXT');
  if (!goalColumns.some(c => c.name === 'review_policy_json')) db.exec('ALTER TABLE delivery_goals ADD COLUMN review_policy_json TEXT');
  if (!goalColumns.some(c => c.name === 'page_delivery_json')) db.exec('ALTER TABLE delivery_goals ADD COLUMN page_delivery_json TEXT');
  // 阻塞来源与观察时间：只有 Herdr pane 主动阻塞才允许按观察自动恢复；观察持续无法
  // 分类时由监控按 observation_since 升级，不能用 updated_at 代替（它只随状态变化）。
  if (!goalColumns.some(c => c.name === 'block_origin')) db.exec('ALTER TABLE delivery_goals ADD COLUMN block_origin TEXT');
  if (!goalColumns.some(c => c.name === 'observation_at')) db.exec('ALTER TABLE delivery_goals ADD COLUMN observation_at TEXT');
  if (!goalColumns.some(c => c.name === 'observation_state')) db.exec('ALTER TABLE delivery_goals ADD COLUMN observation_state TEXT');
  if (!goalColumns.some(c => c.name === 'observation_since')) db.exec('ALTER TABLE delivery_goals ADD COLUMN observation_since TEXT');
  // 基础设施续作额度与执行预算：旧目标保持 0 次续作、无预算记录，升级后不会自动获得新的执行授权。
  if (!goalColumns.some(c => c.name === 'recovery_count')) db.exec('ALTER TABLE delivery_goals ADD COLUMN recovery_count INTEGER NOT NULL DEFAULT 0');
  if (!goalColumns.some(c => c.name === 'max_recoveries')) db.exec('ALTER TABLE delivery_goals ADD COLUMN max_recoveries INTEGER NOT NULL DEFAULT 0');
  if (!goalColumns.some(c => c.name === 'recovery_spent_ms')) db.exec('ALTER TABLE delivery_goals ADD COLUMN recovery_spent_ms INTEGER NOT NULL DEFAULT 0');
  if (!goalColumns.some(c => c.name === 'execution_budget_ms')) db.exec('ALTER TABLE delivery_goals ADD COLUMN execution_budget_ms INTEGER');
  if (!columns.some(c => c.name === 'origin')) db.exec("ALTER TABLE delivery_runs ADD COLUMN origin TEXT NOT NULL DEFAULT 'initial'");
  if (!columns.some(c => c.name === 'parent_run_id')) db.exec('ALTER TABLE delivery_runs ADD COLUMN parent_run_id TEXT');
  // 派发认领记录：对齐作者 task_protocol.py 的 runner_started + command_hash。
  // 二者必须在启动进程之前、与 run 创建同一事务内落库，否则崩溃后无法回答「这次到底起没起」。
  if (!columns.some(c => c.name === 'runner_started_at')) db.exec('ALTER TABLE delivery_runs ADD COLUMN runner_started_at TEXT');
  if (!columns.some(c => c.name === 'launch_command_hash')) db.exec('ALTER TABLE delivery_runs ADD COLUMN launch_command_hash TEXT');
  // 核查记录与续作意图：同一旧 run 与恢复代次只能有一条，重复提交不会产生第二个 run。
  for (const statement of [
    `CREATE TABLE IF NOT EXISTS delivery_recovery_checks (
      token TEXT PRIMARY KEY, goal_id TEXT NOT NULL, run_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL, disposition TEXT NOT NULL, record_json TEXT NOT NULL,
      decided_by TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    'CREATE UNIQUE INDEX IF NOT EXISTS delivery_recovery_checks_fingerprint ON delivery_recovery_checks(goal_id,run_id,fingerprint)',
    'CREATE INDEX IF NOT EXISTS delivery_recovery_checks_goal ON delivery_recovery_checks(goal_id,run_id)',
    `CREATE TABLE IF NOT EXISTS delivery_continuations (
      intent_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, parent_run_id TEXT NOT NULL,
      generation INTEGER NOT NULL, report_json TEXT NOT NULL, fingerprint TEXT NOT NULL,
      timeout_ms INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'intent', new_run_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, started_at TEXT)`,
    'CREATE UNIQUE INDEX IF NOT EXISTS delivery_continuations_parent ON delivery_continuations(goal_id,parent_run_id,generation)',
  ]) db.prepare(statement).run();
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_reviews (
    token TEXT PRIMARY KEY, goal_id TEXT NOT NULL, run_id TEXT NOT NULL,
    claim_json TEXT NOT NULL, until_ms INTEGER NOT NULL, state TEXT NOT NULL,
    record_json TEXT, record_hash TEXT
  ); CREATE INDEX IF NOT EXISTS delivery_reviews_goal ON delivery_reviews(goal_id,run_id);`);
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_followups (
    goal_id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
    next_run_id TEXT, PRIMARY KEY(goal_id,run_id,kind)
  );`);
  db.exec('CREATE TABLE IF NOT EXISTS goal_execution_leases(goal_id TEXT PRIMARY KEY, token TEXT NOT NULL, until_ms INTEGER NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS scheduled_goals (
    id TEXT PRIMARY KEY, goal_id TEXT NOT NULL UNIQUE REFERENCES delivery_goals(id),
    due_ms INTEGER NOT NULL, timezone TEXT NOT NULL, workspace TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', late_policy TEXT NOT NULL,
    grace_ms INTEGER NOT NULL, notification TEXT NOT NULL, error TEXT,
    notice_state TEXT NOT NULL DEFAULT 'pending', notice_receipt TEXT
  ); CREATE INDEX IF NOT EXISTS scheduled_goals_due ON scheduled_goals(state,due_ms);`);
  // 纯提醒独立保存，不创建交付目标；发送意图沿用通知领取前先记 unknown 的保守边界。
  db.exec(`CREATE TABLE IF NOT EXISTS scheduled_reminders (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, text TEXT NOT NULL,
    due_ms INTEGER NOT NULL, timezone TEXT NOT NULL, grace_ms INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', attempted_ms INTEGER, receipt TEXT
  ); CREATE INDEX IF NOT EXISTS scheduled_reminders_due ON scheduled_reminders(state,due_ms);`);
}
