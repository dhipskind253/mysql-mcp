import mysql, { Pool, PoolOptions, RowDataPacket } from "mysql2/promise";
import {
  fetchSecret,
  formatAwsError,
  type AwsConfig,
  type DbSecret,
} from "./aws.js";
import { assertReadOnly, escapeIdent } from "./validation.js";

export type DbManagerConfig = AwsConfig & {
  ssl: boolean;
  sslRejectUnauthorized: boolean;
};

const SECRET_ERROR_PREFIXES = [
  "[AWS_AUTH_REQUIRED]",
  "[AWS_ACCESS_DENIED]",
  "[AWS_SECRET_NOT_FOUND]",
  "[AWS_SECRET_INVALID]",
  "[AWS_ERROR]",
];

function isAlreadyFormatted(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return SECRET_ERROR_PREFIXES.some((p) => msg.startsWith(p));
}

export class DbManager {
  private pool: Pool | null = null;
  private secret: DbSecret | null = null;

  constructor(private cfg: DbManagerConfig) {}

  async getPool(): Promise<Pool> {
    if (this.pool) return this.pool;

    if (!this.secret) {
      try {
        this.secret = await fetchSecret(this.cfg);
      } catch (err) {
        if (isAlreadyFormatted(err)) throw err;
        throw new Error(formatAwsError(err, this.cfg));
      }
    }

    try {
      const opts: PoolOptions = {
        host: this.secret.host,
        port: this.secret.port,
        database: this.secret.database,
        user: this.secret.username,
        password: this.secret.password,
        waitForConnections: true,
        connectionLimit: 5,
        ssl: this.cfg.ssl
          ? { rejectUnauthorized: this.cfg.sslRejectUnauthorized }
          : undefined,
      };
      this.pool = mysql.createPool(opts);
      // verify connectivity
      const conn = await this.pool.getConnection();
      conn.release();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `[DB_CONNECT_FAILED] Could not connect to ${this.secret.host}:${this.secret.port}/${this.secret.database}. ${msg}`,
      );
    }

    return this.pool;
  }

  async refresh(): Promise<void> {
    if (this.pool) {
      try {
        await this.pool.end();
      } catch {
        // ignore — we're tearing it down anyway
      }
      this.pool = null;
    }
    this.secret = null;
    await this.getPool();
  }

  async close(): Promise<void> {
    if (this.pool) {
      try {
        await this.pool.end();
      } catch {
        // ignore
      }
      this.pool = null;
    }
  }

  // ---- introspection -----------------------------------------------------

  private async query<T extends RowDataPacket[]>(
    sql: string,
    params?: unknown[],
  ): Promise<T> {
    const pool = await this.getPool();
    const [rows] = await pool.query<T>(sql, params);
    return rows;
  }

  async listSchemas() {
    return this.query(`
      SELECT SCHEMA_NAME AS schema_name
      FROM INFORMATION_SCHEMA.SCHEMATA
      WHERE SCHEMA_NAME NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
      ORDER BY SCHEMA_NAME
    `);
  }

  async listTables(schema?: string) {
    if (schema) {
      return this.query(
        `
        SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS table_name
        FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_TYPE = 'BASE TABLE' AND TABLE_SCHEMA = ?
        ORDER BY TABLE_SCHEMA, TABLE_NAME
      `,
        [schema],
      );
    }
    return this.query(`
      SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS table_name
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_TYPE = 'BASE TABLE'
        AND TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
      ORDER BY TABLE_SCHEMA, TABLE_NAME
    `);
  }

  async describeTable(schema: string, table: string) {
    return this.query(
      `
      SELECT
        c.COLUMN_NAME AS column_name,
        c.DATA_TYPE AS data_type,
        c.CHARACTER_MAXIMUM_LENGTH AS max_length,
        c.NUMERIC_PRECISION AS \`precision\`,
        c.NUMERIC_SCALE AS scale,
        c.IS_NULLABLE AS is_nullable,
        CASE WHEN c.EXTRA LIKE '%auto_increment%' THEN 'YES' ELSE 'NO' END AS is_auto_increment,
        CASE WHEN k.CONSTRAINT_NAME IS NOT NULL THEN 'YES' ELSE 'NO' END AS is_primary_key,
        c.COLUMN_DEFAULT AS default_value
      FROM INFORMATION_SCHEMA.COLUMNS c
      LEFT JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
        ON k.TABLE_SCHEMA = c.TABLE_SCHEMA
       AND k.TABLE_NAME = c.TABLE_NAME
       AND k.COLUMN_NAME = c.COLUMN_NAME
       AND k.CONSTRAINT_NAME = 'PRIMARY'
      WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
      ORDER BY c.ORDINAL_POSITION
    `,
      [schema, table],
    );
  }

  async listIndexes(schema: string, table: string) {
    return this.query(
      `
      SELECT
        s.INDEX_NAME AS index_name,
        s.INDEX_TYPE AS index_type,
        CASE WHEN s.NON_UNIQUE = 0 THEN 'YES' ELSE 'NO' END AS is_unique,
        CASE WHEN s.INDEX_NAME = 'PRIMARY' THEN 'YES' ELSE 'NO' END AS is_primary_key,
        s.COLUMN_NAME AS column_name,
        s.SEQ_IN_INDEX AS key_ordinal
      FROM INFORMATION_SCHEMA.STATISTICS s
      WHERE s.TABLE_SCHEMA = ? AND s.TABLE_NAME = ?
      ORDER BY
        CASE WHEN s.INDEX_NAME = 'PRIMARY' THEN 0 ELSE 1 END,
        s.INDEX_NAME,
        s.SEQ_IN_INDEX
    `,
      [schema, table],
    );
  }

  async listForeignKeys(schema: string, table: string) {
    return this.query(
      `
      SELECT
        k.CONSTRAINT_NAME AS fk_name,
        k.TABLE_SCHEMA AS parent_schema,
        k.TABLE_NAME AS parent_table,
        k.COLUMN_NAME AS parent_column,
        k.REFERENCED_TABLE_SCHEMA AS referenced_schema,
        k.REFERENCED_TABLE_NAME AS referenced_table,
        k.REFERENCED_COLUMN_NAME AS referenced_column,
        k.ORDINAL_POSITION AS ordinal
      FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
      WHERE k.TABLE_SCHEMA = ?
        AND k.TABLE_NAME = ?
        AND k.REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION
    `,
      [schema, table],
    );
  }

  async listViews(schema?: string) {
    if (schema) {
      return this.query(
        `
        SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS view_name
        FROM INFORMATION_SCHEMA.VIEWS
        WHERE TABLE_SCHEMA = ?
        ORDER BY TABLE_SCHEMA, TABLE_NAME
      `,
        [schema],
      );
    }
    return this.query(`
      SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS view_name
      FROM INFORMATION_SCHEMA.VIEWS
      WHERE TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
      ORDER BY TABLE_SCHEMA, TABLE_NAME
    `);
  }

  async getViewDefinition(
    schema: string,
    view: string,
  ): Promise<string | null> {
    const rows = await this.query(
      `
      SELECT VIEW_DEFINITION AS definition
      FROM INFORMATION_SCHEMA.VIEWS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    `,
      [schema, view],
    );
    return rows[0]?.definition ?? null;
  }

  async listProcedures(schema?: string) {
    if (schema) {
      return this.query(
        `
        SELECT ROUTINE_SCHEMA AS schema_name, ROUTINE_NAME AS procedure_name
        FROM INFORMATION_SCHEMA.ROUTINES
        WHERE ROUTINE_TYPE = 'PROCEDURE' AND ROUTINE_SCHEMA = ?
        ORDER BY ROUTINE_SCHEMA, ROUTINE_NAME
      `,
        [schema],
      );
    }
    return this.query(`
      SELECT ROUTINE_SCHEMA AS schema_name, ROUTINE_NAME AS procedure_name
      FROM INFORMATION_SCHEMA.ROUTINES
      WHERE ROUTINE_TYPE = 'PROCEDURE'
        AND ROUTINE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
      ORDER BY ROUTINE_SCHEMA, ROUTINE_NAME
    `);
  }

  async getProcedureDefinition(
    schema: string,
    proc: string,
  ): Promise<string | null> {
    const rows = await this.query(
      `
      SELECT ROUTINE_DEFINITION AS definition
      FROM INFORMATION_SCHEMA.ROUTINES
      WHERE ROUTINE_TYPE = 'PROCEDURE' AND ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ?
    `,
      [schema, proc],
    );
    return rows[0]?.definition ?? null;
  }

  async sampleRows(schema: string, table: string, n: number) {
    const limit = Math.min(Math.max(Math.floor(n), 1), 100);
    const stmt = `SELECT * FROM ${escapeIdent(schema)}.${escapeIdent(table)} LIMIT ${limit}`;
    const rows = await this.query(stmt);
    return rows.map((row) => truncateRow(row as Record<string, unknown>));
  }

  async runSelect(query: string, maxRows: number) {
    assertReadOnly(query);
    const cap = Math.min(Math.max(Math.floor(maxRows), 1), 1000);
    const rows = await this.query(query);
    const capped = rows
      .slice(0, cap)
      .map((row) => truncateRow(row as Record<string, unknown>));
    return {
      rows: capped,
      row_count_returned: capped.length,
      row_count_total: rows.length,
      truncated: rows.length > capped.length,
    };
  }
}

const MAX_CELL_LEN = 2000;

function truncateRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "string" && v.length > MAX_CELL_LEN) {
      out[k] =
        `${v.slice(0, MAX_CELL_LEN)}… [truncated, full length ${v.length}]`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function formatDbError(err: unknown): string {
  if (err instanceof Error && /^\[[A-Z_]+\]/.test(err.message)) {
    return err.message;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return `[DB_QUERY_FAILED] ${msg}`;
}
