# Testing

```bash
npm run typecheck          # tsc --noEmit, strict
npm test                   # unit + protocol tests, no database needed
npm run lint               # typescript-eslint, strict-type-checked
npm run build && npm run smoke   # start dist/index.js over stdio and check tools/list
npm run demo               # the transcript in docs/demo.md (after build)
npm run test:integration   # needs DATABASE_URL (as mcp_readonly); skipped otherwise
```

What each suite shows:

- **Unit: validator** (`test/unit/validateCatalog.test.ts`). The real catalog
  passes. For each rule above, a small inline catalog that breaks it is
  rejected, including `FROM a JOIN b` with no alias and a sensitive column
  behind an innocent alias.
- **Unit: inputs** (`test/unit/inputs.test.ts`). Out-of-range limits, bad
  hostnames such as `x'; DROP TABLE devices;--`, overlong and control-character
  strings, unknown keys like `sql` are all rejected. `%` and `_` are escaped,
  and every `ILIKE` has a matching `ESCAPE '\'`.
- **Unit: executor** (`test/unit/executor.test.ts`). Projection keeps only
  declared columns and drops sensitive keys at any depth. The row cap holds
  when the executor returns 500 rows. Arguments reach the executor only as
  bind parameters. Against a recording fake pool, `PgExecutor` issues
  `BEGIN READ ONLY`, the timeout, the query, `COMMIT`, and `ROLLBACK` on error.
- **Unit: response size** (`test/unit/response.test.ts`,
  `test/unit/config.test.ts`). Long cells are cut without splitting a
  surrogate pair, trailing rows are dropped until the body fits, escaped
  characters are counted at their serialized size, and one over-wide row yields
  zero rows rather than an oversized response. Out-of-range limits in the
  environment stop the server from starting.
- **Protocol** (`test/protocol/server.test.ts`). A real SDK `Client` connects
  over `InMemoryTransport`. `tools/list` is exactly the catalog, and every
  schema is closed and bounded. Invalid arguments and unknown tools are refused
  before the executor runs, and audited as `rejected`. `find_people` is rate
  limited per session, and rejected calls with large arguments log their size
  only. When a fake executor returns `password_hash`,
  `mfa_secret` and `token_hash`, none of them reaches the client. Database
  errors come back generic. Each tool's `outputSchema` lists exactly its
  columns, and `structuredContent` equals the JSON text. An executor that returns 101 rows of ~1 MB each
  produces a response under 64 KiB, flagged `truncated` and audited.
- **Integration** (`test/integration/database.test.ts`). Runs against
  PostgreSQL loaded with `db/*.sql`, connected as `mcp_readonly`. Every tool
  returns rows with no sensitive keys and none of the seeded secret values.
  Writes through the executor fail with `25006` (read-only transaction), and
  the timeout cancels `pg_sleep`. A fresh session as `mcp_readonly` shows
  `default_transaction_read_only = on`, and writes still get `42501` inside an
  explicit `READ WRITE` transaction. The role gets `42501` on `api_tokens`, on
  `people.password_hash`, and on `SELECT *` or `row_to_json(p)` from `people`.
  Injection-looking inputs return zero rows, not errors.

CI ([.github/workflows/ci.yml](../.github/workflows/ci.yml)) runs typecheck, lint, tests,
build and the stdio smoke test on Node 22 and 24. It also runs the integration
suite against a `postgres:16` service, with `REQUIRE_INTEGRATION=1` so a
missing database fails the job instead of skipping it.
