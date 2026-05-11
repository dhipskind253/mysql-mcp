/**
 * Lexical guardrail for run_select. The actual security boundary is the
 * read-only database login; this just produces friendly errors before the
 * statement reaches the server.
 */
const FORBIDDEN_KEYWORDS = [
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "TRUNCATE",
  "DROP",
  "CREATE",
  "ALTER",
  "GRANT",
  "REVOKE",
  "LOCK",
  "UNLOCK",
  "CALL",
  "LOAD",
  "REPLACE",
  "HANDLER",
  "RENAME",
  "INTO", // SELECT INTO / INSERT INTO
];

export class InvalidQueryError extends Error {
  constructor(message: string) {
    super(`[INVALID_QUERY] ${message}`);
    this.name = "InvalidQueryError";
  }
}

function stripCommentsAndStrings(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, "")
    .replace(/#[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

export function assertReadOnly(sql: string): void {
  if (!sql || !sql.trim()) {
    throw new InvalidQueryError("Empty query.");
  }

  const cleaned = stripCommentsAndStrings(sql).trim();

  // Allow a single trailing semicolon, no others.
  const noTrailingSemi = cleaned.replace(/;\s*$/, "");
  if (noTrailingSemi.includes(";")) {
    throw new InvalidQueryError(
      "Multi-statement batches are not allowed. Submit a single SELECT or WITH (CTE).",
    );
  }

  const firstWord = noTrailingSemi
    .match(/^\s*([A-Za-z_]+)/)?.[1]
    ?.toUpperCase();
  if (firstWord !== "SELECT" && firstWord !== "WITH") {
    throw new InvalidQueryError(
      `Only SELECT or WITH (CTE) statements are allowed; got "${firstWord ?? "unknown"}".`,
    );
  }

  for (const kw of FORBIDDEN_KEYWORDS) {
    const re = new RegExp(`\\b${kw}\\b`, "i");
    if (re.test(noTrailingSemi)) {
      throw new InvalidQueryError(
        `Statement contains forbidden keyword "${kw}". This server is read-only.`,
      );
    }
  }
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function escapeIdent(name: string): string {
  if (!IDENT_RE.test(name)) {
    throw new InvalidQueryError(
      `Invalid identifier "${name}". Identifiers must start with a letter or underscore and contain only letters, digits, and underscores (max 64 chars).`,
    );
  }
  return `\`${name}\``;
}
