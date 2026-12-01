# Design

How guarded-sql-mcp keeps an LLM agent inside a fixed set of read-only queries. The [README](../README.md) has the short version.

## Threat model

Treat everything the model sends as untrusted input. It may have read a
malicious ticket title, a poisoned web page or a crafted email, and its tool
arguments can carry whatever that content asked for. A system prompt that says
"never read the password column" is a request, not an access control. So every
restriction here is enforced in code or in the database, and each one is
covered by a test:

- **No free-form SQL is reachable by the model.** Every tool maps to one
  static, reviewed statement. Arguments are only ever bind parameters.
- **Password and secret columns are excluded by construction.** They are
  rejected in the catalog at startup, stripped from results at runtime, and not
  granted to the database role.
- **The table allowlist is checked in code, not described in a prompt.** A
  catalog entry that touches a table outside the allowlist stops the server
  from starting.
- **A single call cannot flood the model's context.** Rows are capped at
  100, every string cell at 1000 characters, and the whole JSON response at
  64 KiB. Without the byte cap, one call over a few wide rows could return
  megabytes. Anything cut is flagged `truncated: true` in the result and
  recorded in the audit log.

## Defense layers

```mermaid
flowchart TD
    S["Startup: validateCatalog()"] -.->|must pass before the server is built| T
    M["Model: tools/call"] --> T{"Tool in the catalog?"}
    T -- no --> R1["Refused, audited"]
    T -- yes --> V{"Strict zod schema:<br/>bounded fields, no unknown keys"}
    V -- invalid --> R2["Refused and audited,<br/>executor never called"]
    V -- valid --> P["params() builds $1..$n bind values"]
    P --> X["PgExecutor: BEGIN READ ONLY,<br/>SET LOCAL statement_timeout,<br/>static SQL ending in LIMIT, COMMIT"]
    X --> DB[("PostgreSQL as mcp_readonly:<br/>table and column grants")]
    DB --> C["Row cap, then projection onto declared<br/>columns; sensitive keys dropped"]
    C --> SZ["Size cap: long cells cut,<br/>trailing rows dropped to fit 64 KiB"]
    SZ --> OUT["structuredContent + JSON text to the model"]
    X -- error --> E["Generic error to the model,<br/>details to the audit log"]
```

1. **Fixed catalog** ([src/catalog.ts](../src/catalog.ts)). One MCP tool per
   entry. There is no generic query tool and no parameter named `sql`,
   `query` or `statement`.
2. **Input validation.** Each entry has a `z.strictObject` schema. Unknown
   keys are rejected. Every string has a maximum length and usually a pattern
   (hostnames: `^[A-Za-z0-9-]{1,63}$`), every number has explicit bounds,
   `limit` is 1..100. Search text is matched with `ILIKE ... ESCAPE '\'` after
   escaping `%` and `_`, so the model cannot turn a search into a wildcard
   dump. `find_people` needs at least 3 characters and is rate limited to 30
   calls per minute per session, so the people table cannot be listed a letter
   at a time.
3. **Startup catalog validation** ([src/validateCatalog.ts](../src/validateCatalog.ts)).
   Before the server is created, every entry is checked (see
   [What the validator rejects](adding-a-query.md#what-the-validator-rejects)). One bad entry
   means the process exits.
4. **Read-only execution** ([src/executor.ts](../src/executor.ts)). Every call
   runs as `BEGIN READ ONLY`, a transaction-local `statement_timeout` (default
   5 s), the statement, then `COMMIT`, or `ROLLBACK` on any error. Every
   statement must end in `LIMIT`, and at most 100 rows leave the server.
   The `LIMIT` is bound to one row more than requested, so a result can say
   `hasMore: true` when more rows matched than were returned.
5. **Output projection.** Each row is rebuilt from the entry's declared column
   list. Undeclared keys are dropped. Keys matching the sensitive pattern are
   dropped at any depth, including inside JSON values, even if declared. Drops
   are recorded in the audit log.
6. **Response size cap** ([src/response.ts](../src/response.ts)). Every cell
   becomes a JSON scalar (dates as ISO strings, JSON values serialized). String
   cells longer than `MAX_CELL_CHARS` (default 1000) are cut and end with
   `…[truncated N chars]`. Trailing rows are then dropped until the serialized
   body fits `MAX_RESPONSE_BYTES` (default 64 KiB). The result carries
   `truncated: true` and the audit record says how many cells were cut and rows
   dropped.
7. **Database role** ([db/roles.sql](../db/roles.sql)). `mcp_readonly` has
   `SELECT` on the allowlisted tables only, column-level `SELECT` on `people`
   that leaves out `password_hash` and `mfa_secret`, nothing on `api_tokens`,
   and no `CREATE` or `TEMP`. Its sessions default to
   `default_transaction_read_only = on`, `statement_timeout = 5s` and
   `idle_in_transaction_session_timeout = 10s`, so even a session opened
   outside the server (psql with the same credentials) is read-only and
   time-bounded. The code layers do not rely on this, and the integration tests
   check it separately.

Database errors reach the model as a generic message; the SQLSTATE and message
go to the [audit log](#audit-log).

## Audit log

JSON lines on stderr (stdout is the MCP stdio channel), one record per
`tools/call`, whatever the outcome:

| `outcome` | When | Extra fields |
| --- | --- | --- |
| `ok` | The query ran | `rowCount`, `hasMore`, `truncated`, `responseBytes`, `truncation`, `dropped` |
| `error` | The query failed | `error` (SQLSTATE and message; never sent to the model) |
| `rejected` | Refused before the database | `reason`: `unknown_tool`, `invalid_arguments` (with `issues`: field path, code, message) or `rate_limited` |

Arguments are logged as received; for a rejected call larger than 2 KiB only
their size is logged. `AUDIT_REDACT_ARGS=1` replaces every string argument with
`"[redacted]"` in all records. `sessionId` is added when the transport has one.

```json
{"ts":"2026-09-25T16:30:15.850Z","event":"tool_call","tool":"find_people","args":{"name_or_email":"rivera","limit":25},"rowCount":1,"durationMs":3.1,"outcome":"ok","hasMore":false,"truncated":false,"responseBytes":157}
{"ts":"2026-09-25T16:30:16.102Z","event":"tool_call","tool":"find_people","args":{"name_or_email":"ri"},"rowCount":0,"durationMs":0.4,"outcome":"rejected","reason":"invalid_arguments","issues":[{"path":"name_or_email","code":"too_small","message":"Too small: expected string to have >=3 characters"}]}
```

## Limitations and non-goals

- **Not a general SQL tool.** If a question is not covered by the catalog, the
  answer is a new reviewed entry, not a more flexible tool.
- **PostgreSQL only.** The pattern works for SQL Server too, but this
  repository does not implement it.
- **The validator is a guard, not a parser.** It uses regular expressions over
  a small catalog that humans review, and it fails closed on constructs it
  cannot verify (`EXTRACT(x FROM y)`, `IS DISTINCT FROM`, comma joins). Never
  use it to vet SQL from a user or a model. It also cannot see whole-row
  references such as `SELECT p FROM people p`. The column grants catch those,
  and the integration tests show it.
- **Projection works on names, not content.** It removes keys that look
  sensitive. It cannot know whether an innocently named column holds a secret.
- **Tool output is untrusted too.** Names, emails and ticket titles are
  returned to the model by design, and a ticket title can itself contain a
  prompt injection. This server does not sanitize content. The client must
  treat tool results as data.
- **Rate limits are per session and in memory.** `find_people` allows 30
  calls per minute per MCP session (one stdio process is one session). A
  client that restarts the server starts a new window; this slows down
  enumeration, it does not prevent it.
- **The byte cap is per body, and the body is sent twice.** `MAX_RESPONSE_BYTES`
  bounds the JSON body; the same body goes out as `structuredContent` and as
  text, so a result on the wire is at most about twice the cap plus the
  JSON-RPC envelope.
- **The audit log keeps arguments verbatim by default.** Search text such as
  a person's name or email in `find_people` ends up in the log as typed. Set
  `AUDIT_REDACT_ARGS=1` to log every string argument as `"[redacted]"`
  (numbers such as `limit` are kept). Results are never logged, only row
  counts and sizes.
- **No per-user authorization.** It is a local stdio server. Whoever can
  start it gets the database role's access.
