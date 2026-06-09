# mysql-mcp

Read-only MySQL [MCP](https://modelcontextprotocol.io/) server.  
Connection credentials are loaded from **AWS Secrets Manager** — never from disk or environment variables.
This is a light-weight mcp meant for local development use. It avoids Database credentials in your agent config, works nicely with a credential process and tools like aws-vault, and allows for readonly database access and schema discovery.

## Quick start

```bash
npx @dhipskind253/mysql-mcp
```

### Required environment variables

| Variable | Description |
|---|---|
| `AWS_ACCOUNT_ID` | AWS account ID that owns the secret |
| `SECRET_NAME` | Name of the secret in Secrets Manager |
| `AWS_REGION` | AWS region (e.g. `us-east-1`) |
| `SSL` | Enable/disable SSL (default: `true`). Set to `false` to disable. |
| `SSL_REJECT_UNAUTHORIZED` | Verify the server cert chain (default: `true`). Set to `false` to keep TLS encryption but skip chain validation — needed for servers with self-signed or internal-CA certs. |

### Secret format

The secret must be JSON with these fields:

```json
{
  "host": "my-db.cluster-abc.us-west-2.rds.amazonaws.com",
  "port": 3306,
  "database": "mydb",
  "username": "readonly_user",
  "password": "..."
}
```

`dbname` is accepted as an alias for `database` (matching the RDS credential template).

### MCP client configuration

```json
{
  "mcpServers": {
    "mysql": {
      "command": "npx",
      "args": ["-y", "@dhipskind253/mysql-mcp"],
      "env": {
        "AWS_ACCOUNT_ID": "123456789012",
        "SECRET_NAME": "prod/mysql/readonly",
        "AWS_REGION": "us-west-2",
        "SSL": "true",
        "SSL_REJECT_UNAUTHORIZED": "false"
      }
    }
  }
}
```

## Tools

| Tool | Description |
|---|---|
| `list_schemas` | List user-defined schemas (databases) |
| `list_tables` | List tables, optionally filtered by schema |
| `describe_table` | Columns, types, nullability, auto-increment, PK, defaults |
| `list_indexes` | Indexes on a table |
| `list_foreign_keys` | Foreign keys from a table |
| `list_views` | List views, optionally filtered by schema |
| `get_view_definition` | SQL definition of a view |
| `list_procedures` | List stored procedures |
| `get_procedure_definition` | SQL definition of a stored procedure |
| `sample_rows` | `SELECT * LIMIT N` (default 10, max 100) |
| `run_select` | Run a single `SELECT` / `WITH` statement (max 1000 rows) |
| `refresh_secret` | Re-fetch credentials from Secrets Manager and reconnect |

## Security

- Only `SELECT` and `WITH` (CTE) statements are allowed. DML, DDL, `CALL`, and other write operations are rejected before reaching the server.
- The database login should be a read-only user as a defense-in-depth measure.
- Credentials never touch disk or environment variables — they are fetched from Secrets Manager on startup.

## License

MIT
