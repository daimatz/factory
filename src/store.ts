import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { Event, Task } from './types.js';
import { hash, now, redact, uid, UserError } from './util.js';

export class Store {
  db: DatabaseSync;
  constructor(
    public filename: string,
    { readOnly = false }: { readOnly?: boolean } = {},
  ) {
    if (readOnly) {
      this.db = new DatabaseSync(filename, { readOnly: true });
      this.db.exec('PRAGMA busy_timeout=500;');
      return;
    }
    mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, issue_id INTEGER UNIQUE NOT NULL, generation INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT,kind TEXT NOT NULL,message TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations(key TEXT PRIMARY KEY,kind TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,task_id TEXT,kind TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history(task_id TEXT NOT NULL,kind TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(task_id,kind,digest));
      CREATE INDEX IF NOT EXISTS operations_retention ON operations(kind,status,updated_at);
      PRAGMA user_version=1;`);
  }
  close() {
    this.db.close();
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  get<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? (JSON.parse(String(row.value)) as T) : fallback;
  }
  set(key: string, value: unknown) {
    this.db
      .prepare(
        'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, JSON.stringify(value));
  }
  tasks(): Task[] {
    return this.db
      .prepare('SELECT body FROM tasks ORDER BY rowid DESC')
      .all()
      .map((row) => JSON.parse(String(row.body)) as Task);
  }
  task(id: string): Task {
    const row = this.db.prepare('SELECT body FROM tasks WHERE id=?').get(id);
    if (!row) throw new UserError('Task が見つかりません', 404);
    return JSON.parse(String(row.body));
  }
  issueTask(id: number): Task | undefined {
    const row = this.db.prepare('SELECT body FROM tasks WHERE issue_id=?').get(id);
    return row ? JSON.parse(String(row.body)) : undefined;
  }
  insert(task: Task): Task {
    this.db
      .prepare('INSERT OR IGNORE INTO tasks(id,issue_id,generation,body) VALUES(?,?,?,?)')
      .run(task.id, task.issueId, task.generation, JSON.stringify(task));
    const saved = this.issueTask(task.issueId)!;
    this.record(saved);
    return saved;
  }
  save(task: Task, expected = task.generation) {
    const previous = this.task(task.id);
    if (previous.generation !== expected)
      throw new UserError('Task は別の操作で更新されました', 409);
    if (JSON.stringify(previous) === JSON.stringify(task)) return;
    task.updatedAt = now();
    const result = this.db
      .prepare('UPDATE tasks SET generation=?,body=? WHERE id=? AND generation=?')
      .run(task.generation, JSON.stringify(task), task.id, expected);
    if (!result.changes) throw new UserError('Task は別の操作で更新されました', 409);
    this.record(task, previous);
  }
  private record(task: Task, previous?: Task) {
    const internal = new Set(this.get<number[]>('internalcomments:' + task.issueId, []));
    const entries = (task: Task) => ({
      design: task.design,
      implementation: task.implementation,
      verification: task.verification,
      config: task.config,
      input: {
        hash: task.inputHash,
        title: task.issue.title,
        body: task.issue.body,
        comments: task.comments.filter((c) => !internal.has(c.id)),
        designFeedback: task.designFeedback,
      },
    });
    const old = previous ? entries(previous) : undefined;
    for (const [kind, body] of Object.entries(entries(task)))
      if (body && JSON.stringify(body) !== JSON.stringify(old?.[kind as keyof typeof old]))
        this.db
          .prepare('INSERT OR IGNORE INTO history VALUES(?,?,?,?,?)')
          .run(task.id, kind, hash(body), JSON.stringify(body), now());
  }
  history(taskId: string) {
    return this.db
      .prepare(
        'SELECT kind,digest,body,created_at FROM history WHERE task_id=? ORDER BY rowid DESC LIMIT 200',
      )
      .all(taskId)
      .map((row) => ({ ...row, body: JSON.parse(String(row.body)) }));
  }
  change(id: string, fn: (task: Task) => void): Task {
    return this.transaction(() => {
      const task = this.task(id),
        generation = task.generation;
      fn(task);
      this.save(task, generation);
      return task;
    });
  }
  event(taskId: string | null, kind: string, message: string) {
    this.db
      .prepare('INSERT INTO events(task_id,kind,message,created_at) VALUES(?,?,?,?)')
      .run(taskId, kind, redact(message), now());
  }
  events(taskId?: string, after = 0): Event[] {
    return this.db
      .prepare(
        `SELECT * FROM events WHERE id>? ${taskId ? 'AND task_id=?' : ''} ORDER BY id DESC LIMIT 200`,
      )
      .all(...(taskId ? [after, taskId] : [after])) as unknown as Event[];
  }
  operation<T = unknown>(key: string): { status: string; kind: string; body: T } | undefined {
    const row = this.db.prepare('SELECT * FROM operations WHERE key=?').get(key);
    return row
      ? { status: String(row.status), kind: String(row.kind), body: JSON.parse(String(row.body)) }
      : undefined;
  }
  operations(kind: string, status?: string): { key: string; status: string; body: any }[] {
    return this.db
      .prepare(
        `SELECT * FROM operations WHERE kind=? ${status ? 'AND status=?' : ''} ORDER BY rowid`,
      )
      .all(...(status ? [kind, status] : [kind]))
      .map((row) => ({
        key: String(row.key),
        status: String(row.status),
        body: JSON.parse(String(row.body)),
      }));
  }
  putOperation(key: string, kind: string, status: string, body: unknown) {
    this.db
      .prepare(
        'INSERT INTO operations(key,kind,status,body,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET status=excluded.status,body=excluded.body,updated_at=excluded.updated_at',
      )
      .run(key, kind, status, JSON.stringify(body), now());
  }
  pruneOperations(retentionDays = 30) {
    // Keep pending deliveries and intake/merge records: these are recovery and audit evidence.
    this.db
      .prepare(
        `DELETE FROM operations WHERE updated_at < ? AND status IN ('done','failed') AND kind IN ('webhook','reply','close-pr','discord-action','discord-message')`,
      )
      .run(new Date(Date.now() - retentionDays * 86400000).toISOString());
    // Unused buttons may still be valid on active tasks; remove only terminal-task buttons.
    this.db
      .prepare(
        `DELETE FROM operations WHERE kind='discord-action' AND status='pending' AND updated_at < ? AND json_extract(body,'$.id') IN (SELECT id FROM tasks WHERE json_extract(body,'$.state') IN ('completed','cancelled','rejected'))`,
      )
      .run(new Date(Date.now() - retentionDays * 86400000).toISOString());
  }
  run(taskId: string | null, kind: string, body: unknown): string {
    const id = uid();
    this.db
      .prepare('INSERT INTO runs VALUES(?,?,?,?,?,?)')
      .run(id, taskId, kind, 'running', JSON.stringify(body), now());
    return id;
  }
  finishRun(id: string, status: string, body: unknown) {
    this.db
      .prepare('UPDATE runs SET status=?,body=? WHERE id=?')
      .run(status, JSON.stringify(body), id);
  }
  dependencyRuns(alias: string, repository: string) {
    return this.db
      .prepare(
        `SELECT id,kind,status,body,created_at FROM runs
        WHERE task_id IS NULL AND (
          (kind='dependency' AND json_extract(body,'$.group')=?) OR
          (kind='dependency-install' AND json_extract(body,'$.repository')=?)
        ) ORDER BY rowid DESC LIMIT 6`,
      )
      .all(alias, repository)
      .map((row) => ({
        id: String(row.id),
        kind: String(row.kind),
        status: String(row.status),
        created_at: String(row.created_at),
        body: JSON.parse(String(row.body)),
      }));
  }
  runs(taskId: string) {
    return this.db
      .prepare('SELECT * FROM runs WHERE task_id=? ORDER BY created_at DESC LIMIT 100')
      .all(taskId)
      .map((row) => ({
        id: String(row.id),
        task_id: String(row.task_id),
        kind: String(row.kind),
        status: String(row.status),
        created_at: String(row.created_at),
        body: JSON.parse(String(row.body)),
      }));
  }
  interruptedRuns() {
    return this.db.prepare("SELECT * FROM runs WHERE status='running'").all();
  }
  exportSnapshot(destination: string) {
    this.db.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
  }
}
