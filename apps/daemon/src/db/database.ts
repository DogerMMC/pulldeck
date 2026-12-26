import BetterSqlite3 from 'better-sqlite3';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';

export type Row = Record<string, unknown>;
export type Params = Array<string | number | null>;

/**
 * Thin wrapper around better-sqlite3 so tests can swap the file for `:memory:`
 * and only this module knows the driver.
 */
export class Database {
  readonly raw: BetterSqlite3.Database;
  readonly file: string;

  constructor(file: string) {
    this.file = file;
    this.raw = new BetterSqlite3(file);
    this.raw.pragma('journal_mode = WAL');
    this.raw.pragma('foreign_keys = ON');
    this.raw.pragma('busy_timeout = 5000');
    this.raw.pragma('synchronous = NORMAL');
  }

  /** Idempotent DDL application (all statements are IF NOT EXISTS). */
  migrate(): void {
    this.raw.exec(SCHEMA_SQL);
    this.applyColumnMigrations();
    const current = Number(this.raw.pragma('user_version', { simple: true }));
    if (current < SCHEMA_VERSION) this.raw.pragma(`user_version = ${SCHEMA_VERSION}`);

    // VACUUM must run outside a transaction; only when trickle growth is detected.
    this.raw.pragma('auto_vacuum = INCREMENTAL');
  }

  /**
   * Additive column migrations for databases created by an older schema
   * (`CREATE TABLE IF NOT EXISTS` never adds columns to existing tables).
   */
  private applyColumnMigrations(): void {
    const addColumn = (table: string, column: string, definition: string): void => {
      const columns = this.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (columns.length === 0) return; // table not created yet
      if (columns.some((item) => item.name === column)) return;
      this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    };
    addColumn('apps', 'env_file', 'TEXT');
    addColumn('apps', 'registry', 'TEXT');
    addColumn('apps', 'network', 'TEXT');
  }

  get<T = Row>(sql: string, ...params: Params): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: Params): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: Params): BetterSqlite3.RunResult {
    return this.raw.prepare(sql).run(...params);
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  transaction<T>(fn: () => T): T {
    const wrapped = this.raw.transaction(fn);
    return wrapped();
  }

  vacuum(): void {
    this.raw.exec('VACUUM');
  }

  close(): void {
    if (this.raw.open) this.raw.close();
  }
}

export function openDatabase(file: string): Database {
  const db = new Database(file);
  db.migrate();
  return db;
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function toBool(value: unknown): boolean {
  return value === 1 || value === true || value === '1';
}

export function toIntBool(value: boolean): number {
  return value ? 1 : 0;
}
