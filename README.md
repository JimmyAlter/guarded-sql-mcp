# guarded-sql-mcp

[![CI](https://github.com/JimmyAlter/guarded-sql-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/JimmyAlter/guarded-sql-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/JimmyAlter/guarded-sql-mcp)](https://github.com/JimmyAlter/guarded-sql-mcp/releases/latest)

## Why

LLM agents are useful on top of real databases, but handing a model a SQL
connection means trusting whatever ended up in its context: a poisoned ticket
or web page can make it ask for password hashes. guarded-sql-mcp exposes
PostgreSQL through a fixed catalog of reviewed, parameterized, read-only
queries instead. The model picks a query and fills in bounded parameters; it
cannot write SQL, and every restriction is enforced in code or in the database
and covered by a test.

This is a public reimplementation of a pattern I use in five internal,
closed-source MCP servers that expose PostgreSQL and SQL Server to LLM agents; none of that code
is here. It was written from scratch, with a fictional schema and data, so that
the approach and the tests behind it can be read in full.

The schema is a fictional IT asset inventory (sites, devices, people, installed
software, tickets).

How it works, in short: one MCP tool per catalog entry, strict input schemas,
startup validation of every query, `BEGIN READ ONLY` with a statement timeout,
output projected onto declared columns with sensitive keys dropped, row and
size caps, a least-privilege database role, and an audit record for every
call, refused ones included. Details: [docs/design.md](docs/design.md).

## Tools

| Tool | Parameters | Returns |
| --- | --- | --- |
| `list_sites` | none | code, name, city, count of non-retired devices |
| `search_devices` | `site?`, `status?` (online/offline/retired), `os_contains?` (1-40), `limit` | hostname, site, os, status, ip, last_seen_at |
| `get_device` | `hostname` | device, site, and the assigned person's name and email |
| `find_people` | `name_or_email` (3-80; 30 calls/min per session), `limit` | full_name, email, department, site |
| `device_software` | `hostname`, `name_contains?` (1-60), `limit` | name, version, installed_at |
| `stale_devices` | `days` (1-365, default 30), `site?`, `limit` | non-retired devices not seen for `days` or never |
| `open_tickets` | `site?`, `priority?` (low/medium/high/critical), `limit` | ticket_id, title, priority, status, site, hostname, opened_at |

`site` is a site code such as `north-branch`. `limit` is 1-100, default 25.
All tools are annotated `readOnlyHint: true`.

Every tool declares an `outputSchema` derived from its column list, and a
successful result carries the same body twice: as `structuredContent`
(validated against that schema by the SDK) and as JSON text for clients that
do not read structured output:

```json
{"rowCount":1,"hasMore":false,"truncated":false,"rows":[{"full_name":"Sam Rivera","email":"sam.rivera@example.com","department":"IT","site":"north-branch"}]}
```

`hasMore: true` means more rows matched than were returned. `truncated: true`
means the size limits cut a value or dropped rows (layer 6 above). Cells are JSON
scalars: strings, numbers, booleans or `null`; timestamps are ISO 8601
strings.

## Quick start

Requirements: Node.js 22 or later, and Docker for the local database.

From npm (once published), no clone needed: `npx -y guarded-sql-mcp`. From a
clone:

```bash
git clone https://github.com/JimmyAlter/guarded-sql-mcp.git
cd guarded-sql-mcp
docker compose up -d          # postgres:16 with db/schema.sql, roles.sql, seed.sql
npm ci
npm run build                 # produces dist/index.js
```

The server reads its settings from environment variables and does not load
`.env` files. [.env.example](.env.example) lists them, and the MCP client
passes them (see below). Always connect as `mcp_readonly`, never as the owner.
At startup the server logs a `privilege_warning` ([src/roleCheck.ts](src/roleCheck.ts))
if the role is a superuser, has `BYPASSRLS`, is a member of `pg_read_all_data`
or `pg_write_all_data`, can `CREATE` in a schema or create temporary tables,
can write to any table in `public`, has any privilege on a table outside the
allowlist (such as `api_tokens`), or can `SELECT` a column whose name looks
sensitive (such as `people.password_hash`). The integration tests check that
`mcp_readonly` gets no warnings and that the owner gets all of them.

| Variable | Default | |
| --- | --- | --- |
| `DATABASE_URL` | required | A `postgres://` or `postgresql://` URL, e.g. `postgres://mcp_readonly:mcp_readonly_dev@localhost:5432/inventory`. Anything else stops the server at startup |
| `STATEMENT_TIMEOUT_MS` | `5000` | Per-statement timeout inside each transaction (1-600000) |
| `MAX_RESPONSE_BYTES` | `65536` | Upper bound on one tool result's JSON body (4096-1048576) |
| `MAX_CELL_CHARS` | `1000` | Longest string a cell may carry before it is cut (100-100000) |
| `AUDIT_REDACT_ARGS` | off | `1`/`true`/`on`: log string arguments as `"[redacted]"` in the audit log |

**Claude Code:**

```bash
claude mcp add --transport stdio guarded-sql \
  --env DATABASE_URL=postgres://mcp_readonly:mcp_readonly_dev@localhost:5432/inventory \
  -- node /absolute/path/to/guarded-sql-mcp/dist/index.js
```

**Claude Desktop** (or any client that takes an `mcpServers` block):

```json
{
  "mcpServers": {
    "guarded-sql": {
      "command": "node",
      "args": ["/absolute/path/to/guarded-sql-mcp/dist/index.js"],
      "env": {
        "DATABASE_URL": "postgres://mcp_readonly:mcp_readonly_dev@localhost:5432/inventory"
      }
    }
  }
}
```

With the npm package, use `npx -y guarded-sql-mcp` instead of
`node /absolute/path/to/guarded-sql-mcp/dist/index.js` in both snippets.

**Docker:**

```bash
docker build -t guarded-sql-mcp .
docker run -i --rm -e DATABASE_URL=postgres://mcp_readonly:...@host.docker.internal:5432/inventory guarded-sql-mcp
```

`-i` keeps stdin open for the stdio transport. In an MCP client config, use
`"command": "docker"` with those arguments.

The password in `db/roles.sql` and the compose file is for local development.
Anywhere else, set a real one with `ALTER ROLE mcp_readonly PASSWORD '...'`.

## More

- [Design](docs/design.md): threat model, defense layers, audit log, limitations.
- [Demo](docs/demo.md): what an MCP client gets back for a normal call and for refused ones.
- [Adding a query](docs/adding-a-query.md) and what the startup validator rejects.
- [Testing](docs/testing.md): `npm run typecheck && npm run lint && npm test`; integration tests need PostgreSQL.

## License

[MIT](LICENSE) © Thiago Langone
