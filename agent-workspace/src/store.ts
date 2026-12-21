import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface WorkTask {
  id: number;
  title: string;
  target: string | null;
  status: TaskStatus;
  result: string | null;
  error: string | null;
  agentState: string | null;
  paneId: string | null;
  notificationState: string | null;
  cancelRequested?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkEvent {
  id: number;
  taskId: number | null;
  type: string;
  summary: string;
  details: unknown;
  createdAt: string;
}

export class WorkStore {  readonly #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    // WAL lets readers and one writer coexist; busy_timeout makes a second writer wait
    // instead of failing instantly. Several Pi processes share this file (the agent dir is
    // shared by every Pi started in this workspace), so contention is expected: on a
    // collision SQLite returns SQLITE_BUSY, which node:sqlite surfaces as
    // `database is locked` with errcode 5. Its default timeout is 0, so without this
    // pragma every collision is an immediate, fatal error — the other stores here
    // (delivery-protocol, goal-events, mail) already set it.
    this.#db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        target TEXT,
        status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
        result TEXT,
        error TEXT,
        agent_state TEXT,
        pane_id TEXT,
        notification_state TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER REFERENCES tasks(id),
        type TEXT NOT NULL,
        summary TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS events_task_id_idx ON events(task_id, id);
      CREATE INDEX IF NOT EXISTS events_created_at_idx ON events(created_at);
      CREATE TABLE IF NOT EXISTS preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    this.#addTaskColumnIfMissing("agent_state", "TEXT");
    this.#addTaskColumnIfMissing("pane_id", "TEXT");
    this.#addTaskColumnIfMissing("notification_state", "TEXT");
    this.#addTaskColumnIfMissing("completion_confirmed", "INTEGER NOT NULL DEFAULT 0");
    this.#addTaskColumnIfMissing("cancel_requested", "INTEGER NOT NULL DEFAULT 0");
    this.#db.exec(`CREATE TRIGGER IF NOT EXISTS tasks_fence_cancelled_waiter
      BEFORE UPDATE OF status ON tasks
      WHEN OLD.cancel_requested = 1 AND NEW.status IN ('succeeded','failed')
      BEGIN SELECT RAISE(IGNORE); END;`);
    // Older loaded extensions must not turn a polled idle snapshot into success.
    // RAISE(IGNORE) leaves the task running without crashing an old watcher.
    this.#db.exec(`CREATE TRIGGER IF NOT EXISTS tasks_require_confirmed_completion
      BEFORE UPDATE OF status ON tasks
      WHEN NEW.status = 'succeeded' AND NEW.completion_confirmed = 0
      BEGIN SELECT RAISE(IGNORE); END;`);
    this.#db.exec(`
      UPDATE tasks
      SET notification_state = CASE
        WHEN status = 'running' THEN COALESCE(agent_state, 'running')
        ELSE status
      END
      WHERE notification_state IS NULL
    `);
  }

  createTask(title: string, target?: string): WorkTask {
    const result = this.#db.prepare(
      "INSERT INTO tasks(title, target, status) VALUES (?, ?, 'queued')",
    ).run(title, target ?? null);
    return this.getTask(Number(result.lastInsertRowid));
  }

  requestTaskCancellation(id: number): void {
    this.#db.prepare("UPDATE tasks SET cancel_requested=1, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(id);
  }

  setTaskStatus(id: number, status: TaskStatus, result?: string, error?: string): WorkTask {
    this.#db.prepare(`
      UPDATE tasks
      SET status = ?, result = COALESCE(?, result), error = COALESCE(?, error), completion_confirmed = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(status, result ?? null, error ?? null, status === "succeeded" ? 1 : 0, id);
    return this.getTask(id);
  }

  /**
   * Fails a task only while it is still the exact running attempt the caller observed.
   *
   * Status, target and pane are re-checked *inside* the single UPDATE, so a terminal state or
   * a re-target written by another process between the caller's read and this write wins
   * instead of being overwritten. Returns whether this call performed the transition; `false`
   * means the caller's observation is stale and its result must be dropped.
   *
   * `notification_state` is deliberately untouched: the operator still has to hear about the
   * task through the same notification path every other status change uses.
   */
  failRunningTask(id: number, observed: { target: string | null; paneId: string | null }, error: string): boolean {
    const result = this.#db.prepare(`
      UPDATE tasks
      SET status = 'failed', error = COALESCE(?, error), updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'running' AND target IS ? AND pane_id IS ?
    `).run(error, id, observed.target, observed.paneId);
    return result.changes === 1;
  }

  setTaskRuntime(id: number, agentState: string, paneId?: string, result?: string): WorkTask {
    this.#db.prepare(`
      UPDATE tasks
      SET agent_state = ?, pane_id = COALESCE(?, pane_id), result = COALESCE(?, result),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(agentState, paneId ?? null, result ?? null, id);
    return this.getTask(id);
  }

  getTask(id: number): WorkTask {
    const row = this.#db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    if (!row) throw new Error(`Task ${id} does not exist`);
    return mapTask(row);
  }

  recentTasks(limit = 10): WorkTask[] {
    return (this.#db.prepare("SELECT * FROM tasks ORDER BY id DESC LIMIT ?").all(clampLimit(limit)) as unknown as TaskRow[])
      .map(mapTask);
  }

  runningTasks(): WorkTask[] {
    return (this.#db.prepare("SELECT * FROM tasks WHERE status = 'running' ORDER BY id DESC").all() as unknown as TaskRow[])
      .map(mapTask);
  }

  watchdogTasks(): WorkTask[] {
    return (this.#db.prepare(`
      SELECT * FROM tasks
      WHERE status = 'running'
         OR (status != 'running' AND COALESCE(notification_state, '') != status)
      ORDER BY id DESC
    `).all() as unknown as TaskRow[]).map(mapTask);
  }

  setTaskNotificationState(id: number, state: string): WorkTask {
    this.#db.prepare(`
      UPDATE tasks SET notification_state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(state, id);
    return this.getTask(id);
  }

  getPreference(key: string): string | undefined {
    const row = this.#db.prepare("SELECT value FROM preferences WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setPreference(key: string, value: string): void {
    this.#db.prepare(`
      INSERT INTO preferences(key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(key, value);
  }

  recordEvent(type: string, summary: string, details: unknown = {}, taskId?: number): WorkEvent {
    const result = this.#db.prepare(
      "INSERT INTO events(task_id, type, summary, details_json) VALUES (?, ?, ?, ?)",
    ).run(taskId ?? null, type, summary, JSON.stringify(details));
    return this.getEvent(Number(result.lastInsertRowid));
  }

  recentEvents(limit = 20): WorkEvent[] {
    return (this.#db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(clampLimit(limit)) as unknown as EventRow[])
      .map(mapEvent);
  }

  eventsForTask(taskId: number, limit = 20): WorkEvent[] {
    return (this.#db.prepare("SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT ?")
      .all(taskId, clampLimit(limit)) as unknown as EventRow[]).map(mapEvent);
  }

  close(): void {
    this.#db.close();
  }

  getEvent(id: number): WorkEvent {
    const row = this.#db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow | undefined;
    if (!row) throw new Error(`Event ${id} does not exist`);
    return mapEvent(row);
  }


  #addTaskColumnIfMissing(name: string, definition: string): void {
    const columns = this.#db.prepare("PRAGMA table_info(tasks)").all() as unknown as Array<{ name: string }>;
    if (!columns.some((column) => column.name === name)) {
      this.#db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${definition}`);
    }
  }
}

interface TaskRow {
  cancel_requested: number;
  id: number;
  title: string;
  target: string | null;
  status: TaskStatus;
  result: string | null;
  error: string | null;
  agent_state: string | null;
  pane_id: string | null;
  notification_state: string | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  id: number;
  task_id: number | null;
  type: string;
  summary: string;
  details_json: string;
  created_at: string;
}

function mapTask(row: TaskRow): WorkTask {
  return {
    id: row.id,
    title: row.title,
    target: row.target,
    status: row.status,
    result: row.result,
    error: row.error,
    agentState: row.agent_state,
    paneId: row.pane_id,
    notificationState: row.notification_state,
    cancelRequested: row.cancel_requested === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEvent(row: EventRow): WorkEvent {
  return {
    id: row.id,
    taskId: row.task_id,
    type: row.type,
    summary: row.summary,
    details: parseJson(row.details_json),
    createdAt: row.created_at,
  };
}

/**
 * SQLITE_BUSY (5) / SQLITE_LOCKED (6): another connection held the write lock past the
 * busy timeout. Transient cross-process contention, never a reason to end the process.
 * Unknown errors must stay distinguishable so they keep their observability.
 */
export function isSqliteContention(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  if (errcode === 5 || errcode === 6) return true;
  return typeof message === "string" && /database is locked|database table is locked|SQLITE_BUSY/i.test(message);
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return { raw: value };
  }
}

function clampLimit(limit: number): number {
  return Math.max(1, Math.min(Math.trunc(limit), 100));
}
