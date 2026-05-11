#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DbManager, formatDbError } from "./db.js";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) {
    console.error(`mysql-mcp: missing required env var ${name}`);
    process.exit(1);
  }
  return v.trim();
}

const cfg = {
  awsAccountId: requireEnv("AWS_ACCOUNT_ID"),
  secretName: requireEnv("SECRET_NAME"),
  awsRegion: requireEnv("AWS_REGION"),
  ssl: process.env.SSL?.toLowerCase() !== "false",
  sslRejectUnauthorized:
    process.env.SSL_REJECT_UNAUTHORIZED?.toLowerCase() !== "false",
};

const db = new DbManager(cfg);

const server = new McpServer({
  name: "mysql-mcp",
  version: "0.1.0",
});

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

async function runTool(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const value = await fn();
    const text =
      typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return { content: [{ type: "text", text }] };
  } catch (err) {
    return {
      content: [{ type: "text", text: formatDbError(err) }],
      isError: true,
    };
  }
}

server.tool(
  "list_schemas",
  "List user-defined schemas (databases) in the MySQL server.",
  {},
  async () => runTool(() => db.listSchemas()),
);

server.tool(
  "list_tables",
  "List tables, optionally filtered by schema.",
  {
    schema: z
      .string()
      .optional()
      .describe(
        "Optional schema (database) name. If omitted, returns tables from all user schemas.",
      ),
  },
  async ({ schema }) => runTool(() => db.listTables(schema)),
);

server.tool(
  "describe_table",
  "Return columns, data types, nullability, auto-increment, primary key, and defaults for a table.",
  {
    schema: z.string().describe("Schema (database) name."),
    table: z.string().describe("Table name."),
  },
  async ({ schema, table }) => runTool(() => db.describeTable(schema, table)),
);

server.tool(
  "list_indexes",
  "List indexes on a table, one row per (index, column).",
  {
    schema: z.string(),
    table: z.string(),
  },
  async ({ schema, table }) => runTool(() => db.listIndexes(schema, table)),
);

server.tool(
  "list_foreign_keys",
  "List foreign keys originating from a table.",
  {
    schema: z.string(),
    table: z.string(),
  },
  async ({ schema, table }) => runTool(() => db.listForeignKeys(schema, table)),
);

server.tool(
  "list_views",
  "List views, optionally filtered by schema.",
  {
    schema: z.string().optional(),
  },
  async ({ schema }) => runTool(() => db.listViews(schema)),
);

server.tool(
  "get_view_definition",
  "Return the SQL definition of a view.",
  {
    schema: z.string(),
    view: z.string(),
  },
  async ({ schema, view }) =>
    runTool(async () => {
      const def = await db.getViewDefinition(schema, view);
      return def ?? `[NOT_FOUND] View ${schema}.${view} not found.`;
    }),
);

server.tool(
  "list_procedures",
  "List stored procedures, optionally filtered by schema.",
  {
    schema: z.string().optional(),
  },
  async ({ schema }) => runTool(() => db.listProcedures(schema)),
);

server.tool(
  "get_procedure_definition",
  "Return the SQL definition of a stored procedure. (Definitions are read-only — this server cannot CALL procedures.)",
  {
    schema: z.string(),
    procedure: z.string(),
  },
  async ({ schema, procedure }) =>
    runTool(async () => {
      const def = await db.getProcedureDefinition(schema, procedure);
      return def ?? `[NOT_FOUND] Procedure ${schema}.${procedure} not found.`;
    }),
);

server.tool(
  "sample_rows",
  "Return up to N rows from a table (SELECT * LIMIT N). Default 10, max 100.",
  {
    schema: z.string(),
    table: z.string(),
    n: z.number().int().positive().max(100).default(10),
  },
  async ({ schema, table, n }) =>
    runTool(() => db.sampleRows(schema, table, n)),
);

server.tool(
  "run_select",
  "Run a single SELECT or WITH (CTE) statement. DML/DDL/CALL are rejected before reaching the server. Results are capped at max_rows (default 100, hard max 1000).",
  {
    query: z.string().describe("A single SELECT or WITH statement."),
    max_rows: z.number().int().positive().max(1000).default(100),
  },
  async ({ query, max_rows }) => runTool(() => db.runSelect(query, max_rows)),
);

server.tool(
  "refresh_secret",
  "Re-fetch the database credentials from AWS Secrets Manager and reconnect. Call this after running `aws sso login` to recover from an expired session, or after the secret has been rotated.",
  {},
  async () =>
    runTool(async () => {
      await db.refresh();
      return "Secret refreshed and connection re-established.";
    }),
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("mysql-mcp: fatal startup error:", err);
  process.exit(1);
});

const shutdown = () => {
  db.close().finally(() => process.exit(0));
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
