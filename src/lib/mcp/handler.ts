// Request handling for the ChatGPT MCP endpoints, kept out of the route files
// because Next.js only allows HTTP-method and config exports from route.ts.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { createMcpHandler, type McpServer as ModernMcpServer } from "@modelcontextprotocol/server";
import {
  PRICEBOOK_RESOURCE,
  checkMcpToken,
  requestOrigin,
  wwwAuthenticate,
  type ClaimsVerifier,
  type McpCaller,
  type McpResource,
} from "./auth";
import type { PricebookLoader } from "./pricebook";
import { createPricebookMcpServer } from "./server";

/** One line per MCP request. Never the token, tool arguments or tool output: only what's needed to see who called what and how it went. */
export type McpLogLine = Record<string, unknown>;
export type McpLogger = (line: McpLogLine) => void;

export const consoleMcpLogger: McpLogger = (line) => console.info(`[mcp] ${JSON.stringify(line)}`);

interface ServeDepsBase {
  verify: ClaimsVerifier;
  resource: McpResource;
  /** Defaults to console.info, which Vercel's logs show. */
  log?: McpLogger;
  /** Extra fields about a signed-in caller, e.g. whether they're an editor. */
  describe?: (caller: McpCaller) => McpLogLine;
}

/** A connector on SDK v1 (protocol up to 2025-11-25). */
export interface ServeMcpDeps extends ServeDepsBase {
  createServer: (caller: McpCaller) => McpServer;
}

/** A connector on SDK v2: the 2026-07-28 protocol, with 2025-era clients served by its stateless fallback. */
export interface ServeModernMcpDeps extends ServeDepsBase {
  createServer: (caller: McpCaller) => ModernMcpServer;
}

interface RpcSummary {
  methods: string[];
  tools: string[];
  /** The id of a single request, for an error reply; null for a batch or a notification. */
  id: string | number | null;
}

/** The JSON-RPC methods in a request body, and the tool names of any tools/call. */
async function summarizeRequest(req: Request): Promise<RpcSummary> {
  try {
    const body: unknown = JSON.parse(await req.clone().text());
    const messages = (Array.isArray(body) ? body : [body]) as Array<{ method?: unknown; id?: unknown; params?: { name?: unknown } }>;
    const methods = messages.map((m) => (typeof m?.method === "string" ? m.method : "?"));
    const tools = messages
      .filter((m) => m?.method === "tools/call" && typeof m.params?.name === "string")
      .map((m) => m.params!.name as string);
    const only = !Array.isArray(body) ? messages[0]?.id : undefined;
    const id = typeof only === "string" || typeof only === "number" ? only : null;
    return { methods, tools, id };
  } catch {
    return { methods: ["unreadable"], tools: [], id: null };
  }
}

/** The 2026-07-28 spec's code for a version this server doesn't speak. */
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/**
 * A client on a newer MCP spec (ChatGPT sends 2026-07-28 and `server/discover`)
 * falls back to the initialize handshake only when the reply is the spec's
 * UnsupportedProtocolVersionError: HTTP 400, code -32022, data.supported. The
 * SDK's own 400 uses a generic -32000 with the versions only in the message,
 * which ChatGPT doesn't treat as "fall back", so it never gets the tools.
 * Returns null when the request is one this server handles normally.
 */
function protocolMismatch(req: Request, rpc: RpcSummary): { response: Response; reason: string } | null {
  const requested = req.headers.get("mcp-protocol-version");
  if (requested && !SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return {
      reason: `unsupported_version:${requested.slice(0, 20)}`,
      response: Response.json(
        {
          jsonrpc: "2.0",
          id: rpc.id,
          error: {
            code: UNSUPPORTED_PROTOCOL_VERSION,
            message: "Unsupported protocol version",
            data: { supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested },
          },
        },
        { status: 400 }
      ),
    };
  }
  // server/discover under a version we do speak: the spec's "Method not found" is a 404.
  if (rpc.methods.length === 1 && rpc.methods[0] === "server/discover") {
    return {
      reason: "method_not_found:server/discover",
      response: Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }, { status: 404 }),
    };
  }
  return null;
}

/**
 * The JSON-RPC message(s) in a reply: a JSON body, or the `data:` lines of an
 * SSE body (SDK v2 answers 2025-era requests as a short event stream).
 */
export async function readRpcBody(res: Response): Promise<unknown> {
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("application/json")) return res.clone().json();
  if (!type.includes("text/event-stream")) return undefined;
  const messages = (await res.clone().text())
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()) as unknown);
  return messages.length === 1 ? messages[0] : messages;
}

/** For tools/list: the tool names sent back. For tools/call: whether the tool reported an error. */
async function summarizeResponse(res: Response, rpc: RpcSummary): Promise<McpLogLine> {
  if (!rpc.methods.includes("tools/list") && !rpc.methods.includes("tools/call")) return {};
  try {
    const body: unknown = await readRpcBody(res);
    if (body === undefined) return {};
    const replies = (Array.isArray(body) ? body : [body]) as Array<{
      result?: { tools?: Array<{ name?: unknown }>; isError?: unknown };
      error?: { code?: unknown };
    }>;
    const out: McpLogLine = {};
    if (rpc.methods.includes("tools/list")) out.listed = replies.flatMap((r) => r?.result?.tools ?? []).map((t) => String(t?.name));
    if (rpc.methods.includes("tools/call")) out.toolError = replies.some((r) => r?.result?.isError === true || r?.error !== undefined);
    const rpcErrors = replies.map((r) => r?.error?.code).filter((c) => c !== undefined);
    if (rpcErrors.length) out.rpcErrors = rpcErrors;
    return out;
  } catch {
    return {};
  }
}

/** The token check and the request's log fields, shared by both SDK paths: a 401 Response, or the caller and log helpers. */
async function admit(req: Request, deps: ServeDepsBase) {
  const started = Date.now();
  const log = deps.log ?? consoleMcpLogger;
  const rpc = await summarizeRequest(req);
  const base: McpLogLine = {
    resource: deps.resource.path,
    methods: rpc.methods,
    ...(rpc.tools.length ? { tool: rpc.tools } : {}),
    ua: (req.headers.get("user-agent") ?? "").slice(0, 80),
  };
  const header = req.headers.get("authorization");
  const check = await checkMcpToken(header, deps.verify);
  if (!check.ok) {
    log({ ...base, status: 401, auth: check.reason, ...(check.detail ? { detail: check.detail } : {}), ms: Date.now() - started });
    return Response.json(
      { error: header ? "invalid_token" : "unauthorized" },
      {
        status: 401,
        headers: { "WWW-Authenticate": wwwAuthenticate(requestOrigin(req), Boolean(header), deps.resource) },
      }
    );
  }
  const { caller } = check;
  const who: McpLogLine = { auth: "ok", user: caller.userId, client: caller.clientId, ...(deps.describe?.(caller) ?? {}) };
  const done = async (res: Response) => {
    log({ ...base, ...who, status: res.status, ...(await summarizeResponse(res, rpc)), ms: Date.now() - started });
    return res;
  };
  const failed = (err: unknown) => {
    log({ ...base, ...who, status: 500, error: err instanceof Error ? err.message.slice(0, 200) : "unknown", ms: Date.now() - started });
  };
  return { caller, rpc, base, who, log, started, done, failed };
}

const authInfoOf = (caller: McpCaller) => ({
  token: caller.token,
  clientId: caller.clientId,
  scopes: [],
  extra: { userId: caller.userId },
});

export async function serveMcp(req: Request, deps: ServeMcpDeps): Promise<Response> {
  const gate = await admit(req, deps);
  if (gate instanceof Response) return gate;
  const { caller, base, who, log, started, done, failed } = gate;

  const mismatch = protocolMismatch(req, gate.rpc);
  if (mismatch) {
    log({ ...base, ...who, status: mismatch.response.status, protocol: mismatch.reason, ms: Date.now() - started });
    return mismatch.response;
  }

  // Stateless: a fresh server and transport per request, plain JSON replies.
  const server = deps.createServer(caller);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await done(await transport.handleRequest(req, { authInfo: authInfoOf(caller) }));
  } catch (err) {
    failed(err);
    throw err;
  } finally {
    await server.close();
  }
}

/**
 * The same token check and log line, served by SDK v2: 2026-07-28 clients
 * (ChatGPT in a chat: server/discover, then per-request envelopes) get the
 * modern protocol, and 2025-era clients (ChatGPT when an app is installed:
 * initialize, tools/list) get v2's stateless legacy fallback. One fresh
 * server per request, plain JSON replies.
 */
export async function serveMcpModern(req: Request, deps: ServeModernMcpDeps): Promise<Response> {
  const gate = await admit(req, deps);
  if (gate instanceof Response) return gate;
  const { caller, done, failed } = gate;

  const handler = createMcpHandler(() => deps.createServer(caller), { legacy: "stateless", responseMode: "json" });
  try {
    return await done(await handler.fetch(req, { authInfo: authInfoOf(caller) }));
  } catch (err) {
    failed(err);
    throw err;
  } finally {
    await handler.close();
  }
}

// The price book connector's entry point, unchanged for its route and tests.
export async function handleMcpRequest(
  req: Request,
  deps: { verify: ClaimsVerifier; load: PricebookLoader }
): Promise<Response> {
  return serveMcp(req, {
    verify: deps.verify,
    resource: PRICEBOOK_RESOURCE,
    createServer: () => createPricebookMcpServer(deps.load),
  });
}

// Stateless servers have no SSE stream to open and no session to delete.
export function methodNotAllowed(): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
    { status: 405, headers: { Allow: "POST" } }
  );
}
