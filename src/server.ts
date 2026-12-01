/**
 * MCP server wiring. One tool per catalog entry and nothing else: there is no
 * tool that accepts SQL, and no code path that turns an argument into SQL text.
 */
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AuditLog, type ToolCallRecord } from './audit.js';
import { CATALOG, type CatalogEntry, type RateLimit } from './catalog.js';
import { runQuery, type Executor } from './executor.js';
import { MAX_CELL_CHARS_BOUNDS, MAX_RESPONSE_BYTES_BOUNDS, MAX_ROWS } from './policy.js';
import { DEFAULT_RESPONSE_LIMITS, outputSchemaFor, shapeResponse, type ResponseLimits } from './response.js';
import { validateCatalog } from './validateCatalog.js';

export const SERVER_NAME = 'guarded-sql-mcp';
/**
 * Read from package.json, the single source of the version. The relative path
 * is the same from src/ (tests) and dist/ (the published build), and npm always
 * ships package.json.
 */
export const SERVER_VERSION = readPackageVersion();

function readPackageVersion(): string {
  const pkg: unknown = createRequire(import.meta.url)('../package.json');
  if (typeof pkg === 'object' && pkg !== null && 'version' in pkg && typeof pkg.version === 'string') {
    return pkg.version;
  }
  throw new Error('package.json has no version');
}

export interface ServerOptions {
  readonly catalog?: readonly CatalogEntry[];
  readonly audit?: AuditLog;
  /** Row cap per call: an integer from 1 to MAX_ROWS (100). It can only lower the cap. */
  readonly maxRows?: number;
  /**
   * Response size limits. Defaults to 64 KiB per response and 1000 characters
   * per cell; values outside the bounds accepted from the environment are rejected.
   */
  readonly limits?: ResponseLimits;
  /** Clock for the per-session rate limits, in milliseconds. Tests only. */
  readonly now?: () => number;
}

/** Arguments larger than this are not copied into the audit log of a rejected call. */
const MAX_LOGGED_ARGS_BYTES = 2048;

/** Bounds accepted for a catalog entry's rateLimit. */
const RATE_LIMIT_BOUNDS = {
  maxCalls: { min: 1, max: 10_000 },
  windowMs: { min: 1_000, max: 86_400_000 },
} as const;

const TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function createServer(executor: Executor, options: ServerOptions = {}): McpServer {
  const catalog = options.catalog ?? CATALOG;
  const audit = options.audit ?? new AuditLog();
  // Options can only tighten the policy. A caller passing maxRows: 10_000
  // gets an error, not a server that returns 10,000 rows.
  const maxRows = checkedInteger('maxRows', options.maxRows ?? MAX_ROWS, { min: 1, max: MAX_ROWS });
  const limits: ResponseLimits = {
    maxResponseBytes: checkedInteger(
      'limits.maxResponseBytes',
      options.limits?.maxResponseBytes ?? DEFAULT_RESPONSE_LIMITS.maxResponseBytes,
      MAX_RESPONSE_BYTES_BOUNDS,
    ),
    maxCellChars: checkedInteger(
      'limits.maxCellChars',
      options.limits?.maxCellChars ?? DEFAULT_RESPONSE_LIMITS.maxCellChars,
      MAX_CELL_CHARS_BOUNDS,
    ),
  };

  // A server is never built from a catalog that has not passed validation.
  validateCatalog(catalog);
  for (const entry of catalog) {
    if (entry.rateLimit !== undefined) {
      checkedInteger(`${entry.name}.rateLimit.maxCalls`, entry.rateLimit.maxCalls, RATE_LIMIT_BOUNDS.maxCalls);
      checkedInteger(`${entry.name}.rateLimit.windowMs`, entry.rateLimit.windowMs, RATE_LIMIT_BOUNDS.windowMs);
    }
  }
  const byName = new Map(catalog.map((entry) => [entry.name, entry]));
  const rateLimiter = new SlidingWindowLimiter(options.now ?? (() => performance.now()));

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Read-only access to an IT asset inventory through a fixed set of queries. ' +
        `Each tool returns at most ${maxRows} rows as JSON, and at most ${limits.maxResponseBytes} bytes. ` +
        'hasMore: true means more rows matched than were returned; narrow the filters. ' +
        'truncated: true means long values were cut or rows were dropped to fit the size limit.',
    },
  );

  for (const entry of catalog) {
    server.registerTool(
      entry.name,
      {
        title: entry.title,
        description: entry.description,
        // The SDK validates arguments against this strict schema before the
        // handler runs; runQuery parses them again before touching the database.
        inputSchema: entry.input,
        // Derived from the declared columns. Results carry the same body as
        // structuredContent and, for older clients, as JSON text.
        outputSchema: outputSchemaFor(entry.columns),
        annotations: TOOL_ANNOTATIONS,
      },
      // Never called: tools/call is answered by the handler installed below.
      // Registering still gives the SDK the schemas it lists in tools/list.
      () => {
        throw new Error('unreachable');
      },
    );
  }

  // Replaces the SDK's tools/call handler, which validates arguments before any
  // tool code runs and so would refuse bad calls without a trace in the audit
  // log. Every call now gets exactly one audit record: unknown tools, rate
  // limited calls and invalid arguments are logged with outcome "rejected".
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const started = performance.now();
    const { name } = request.params;
    const args: unknown = request.params.arguments ?? {};
    const sessionId = extra.sessionId;
    const entry = byName.get(name);

    const reject = (reason: NonNullable<ToolCallRecord['reason']>, text: string, issues?: ToolCallRecord['issues']): CallToolResult => {
      audit.toolCall({
        tool: name,
        args: loggableArgs(args),
        rowCount: 0,
        durationMs: elapsedMs(started),
        outcome: 'rejected',
        reason,
        ...(issues ? { issues } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
      return { isError: true, content: [{ type: 'text', text }] };
    };

    if (!entry) {
      return reject('unknown_tool', `Tool ${name} not found`);
    }
    if (entry.rateLimit && !rateLimiter.allow(`${sessionId ?? ''}\u0000${entry.name}`, entry.rateLimit)) {
      const seconds = Math.ceil(entry.rateLimit.windowMs / 1000);
      return reject(
        'rate_limited',
        `Rate limit for ${entry.name}: at most ${entry.rateLimit.maxCalls} calls per ${seconds} seconds. Try again later.`,
      );
    }
    const parsed = await entry.input.safeParseAsync(args);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        code: issue.code,
        message: issue.message,
      }));
      const detail = issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join('; ');
      return reject('invalid_arguments', `Input validation error: Invalid arguments for tool ${entry.name}: ${detail}`, issues);
    }
    return callTool(entry, parsed.data, started, sessionId);
  });

  return server;

  async function callTool(entry: CatalogEntry, args: unknown, started: number, sessionId: string | undefined): Promise<CallToolResult> {
    const session = sessionId !== undefined ? { sessionId } : {};
    try {
      const result = await runQuery(executor, entry, args, maxRows);
      const response = shapeResponse(result.rows, result.hasMore, limits);
      const hasDrops = result.dropped.undeclared.length > 0 || result.dropped.sensitive.length > 0;
      audit.toolCall({
        tool: entry.name,
        args,
        rowCount: response.body.rowCount,
        durationMs: elapsedMs(started),
        outcome: 'ok',
        hasMore: response.body.hasMore,
        truncated: response.body.truncated,
        responseBytes: response.bytes,
        ...(response.body.truncated
          ? { truncation: { cellsTruncated: response.cellsTruncated, rowsDropped: response.rowsDropped } }
          : {}),
        ...(hasDrops ? { dropped: result.dropped } : {}),
        ...session,
      });
      return { content: [{ type: 'text', text: response.text }], structuredContent: { ...response.body } };
    } catch (err) {
      // Database errors can name tables, columns, constraints or values. The
      // model gets a generic message; the details go to the audit log only.
      audit.toolCall({
        tool: entry.name,
        args,
        rowCount: 0,
        durationMs: elapsedMs(started),
        outcome: 'error',
        error: describeError(err),
        ...session,
      });
      return {
        isError: true,
        content: [{ type: 'text', text: `The ${entry.name} query failed. Details were recorded in the server log.` }],
      };
    }
  }
}

function checkedInteger(name: string, value: number, bounds: { readonly min: number; readonly max: number }): number {
  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    throw new RangeError(`${name} must be an integer between ${bounds.min} and ${bounds.max}, got ${value}`);
  }
  return value;
}

function elapsedMs(started: number): number {
  return Math.round((performance.now() - started) * 10) / 10;
}

function describeError(err: unknown): { code?: string; message: string } {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? { code, message: err.message } : { message: err.message };
  }
  return { message: String(err) };
}

/**
 * Rejected calls can carry anything the client sent. Small arguments are logged
 * as they are (and redacted like any other call when AUDIT_REDACT_ARGS is on);
 * large ones are replaced by their size, so a client cannot flood the log.
 */
function loggableArgs(args: unknown): unknown {
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(args));
  } catch {
    return { omitted: 'not serializable' };
  }
  return bytes <= MAX_LOGGED_ARGS_BYTES ? args : { omitted: `${bytes} bytes` };
}

/** Per-key sliding window: at most maxCalls timestamps within the last windowMs. */
class SlidingWindowLimiter {
  private readonly calls = new Map<string, number[]>();

  constructor(private readonly now: () => number) {}

  allow(key: string, limit: RateLimit): boolean {
    const now = this.now();
    const recent = (this.calls.get(key) ?? []).filter((t) => now - t < limit.windowMs);
    if (recent.length >= limit.maxCalls) {
      this.calls.set(key, recent);
      return false;
    }
    recent.push(now);
    this.calls.set(key, recent);
    return true;
  }
}
