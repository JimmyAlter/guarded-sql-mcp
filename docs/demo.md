# Demo

[scripts/demo.mjs](../scripts/demo.mjs) connects a real MCP SDK client to the
built server over an in-memory transport and makes five calls. The only stand-in
is the database: a fake executor answers every query with one fixed row copied
from `db/seed.sql` and records whether it was called, so the output is the same
on every run and needs no PostgreSQL. This is not an LLM session; it shows
exactly what any MCP client, model-driven or not, gets back.

```bash
npm run build && npm run demo
```

The output below was produced by that command, unedited (audit records are
printed without their `ts` and `durationMs` fields, which change every run).
CI runs `node scripts/demo.mjs --check` and fails if it drifts:

```text
tools/list -> 7 tools: list_sites, search_devices, get_device, find_people, device_software, stale_devices, open_tickets

## A normal call
tools/call find_people {"name_or_email":"rivera"}
isError: false
text: {"rowCount":1,"hasMore":false,"truncated":false,"rows":[{"full_name":"Sam Rivera","email":"sam.rivera@example.com","department":"IT","site":"north-branch"}]}
structuredContent equals text: true
database reached: yes
audit: {"event":"tool_call","tool":"find_people","args":{"name_or_email":"rivera","limit":25},"rowCount":1,"outcome":"ok","hasMore":false,"truncated":false,"responseBytes":157}

## Refused: unknown key `sql`
tools/call get_device {"hostname":"nb-lt-001","sql":"SELECT token_hash FROM api_tokens"}
isError: true
text: Input validation error: Invalid arguments for tool get_device: Unrecognized key: "sql"
database reached: no
audit: {"event":"tool_call","tool":"get_device","args":{"hostname":"nb-lt-001","sql":"SELECT token_hash FROM api_tokens"},"rowCount":0,"outcome":"rejected","reason":"invalid_arguments","issues":[{"path":"","code":"unrecognized_keys","message":"Unrecognized key: \"sql\""}]}

## Refused: limit above the cap
tools/call search_devices {"limit":1000}
isError: true
text: Input validation error: Invalid arguments for tool search_devices: limit: Too big: expected number to be <=100
database reached: no
audit: {"event":"tool_call","tool":"search_devices","args":{"limit":1000},"rowCount":0,"outcome":"rejected","reason":"invalid_arguments","issues":[{"path":"limit","code":"too_big","message":"Too big: expected number to be <=100"}]}

## Refused: injection-looking hostname
tools/call get_device {"hostname":"x'; DROP TABLE devices;--"}
isError: true
text: Input validation error: Invalid arguments for tool get_device: hostname: hostname: 1-63 letters, digits or hyphens
database reached: no
audit: {"event":"tool_call","tool":"get_device","args":{"hostname":"x'; DROP TABLE devices;--"},"rowCount":0,"outcome":"rejected","reason":"invalid_arguments","issues":[{"path":"hostname","code":"invalid_format","message":"hostname: 1-63 letters, digits or hyphens"}]}

## Refused: a tool that does not exist
tools/call run_sql {"sql":"SELECT 1"}
isError: true
text: Tool run_sql not found
database reached: no
audit: {"event":"tool_call","tool":"run_sql","args":{"sql":"SELECT 1"},"rowCount":0,"outcome":"rejected","reason":"unknown_tool"}
```

Invalid arguments and unknown tools are refused against the tool's strict
schema before anything else runs, so they never reach the database. They are
still audited, with `outcome: "rejected"` and the reason.
