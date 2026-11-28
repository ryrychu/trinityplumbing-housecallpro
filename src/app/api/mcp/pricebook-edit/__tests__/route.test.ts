// @vitest-environment node
import { describe, it, expect, vi, afterEach } from "vitest";
import { POST, GET, DELETE } from "../route";
import { GET as metadataGET } from "@/app/.well-known/oauth-protected-resource/api/mcp/pricebook-edit/route";
import { readRpcBody, serveMcpModern as serveMcp } from "@/lib/mcp/handler";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernHttp } from "@modelcontextprotocol/client";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyHttp } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PRICEBOOK_EDIT_RESOURCE } from "@/lib/mcp/auth";
import { createPricebookEditMcpServer } from "@/lib/mcp/pricebookEdit/server";
import { NOT_EDITOR_TEXT } from "@/lib/pricebook/edit/deps";
import { DAVE, NOW, fakeSlack, fakeWriter, ids, memoryStore } from "@/lib/pricebook/edit/__tests__/fakes";

afterEach(() => vi.unstubAllEnvs());

function rpc(body: unknown, auth?: string) {
  return new Request("https://ops.example.com/api/mcp/pricebook-edit", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(auth ? { authorization: auth } : {}),
    },
    body: JSON.stringify(body),
  });
}

const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

describe("/api/mcp/pricebook-edit", () => {
  it.each([undefined, "", "TRUE", "1"])("is off when MCP_PRICEBOOK_EDIT_ENABLED is %j", async (value) => {
    if (value !== undefined) vi.stubEnv("MCP_PRICEBOOK_EDIT_ENABLED", value);
    const res = await POST(rpc(LIST, "Bearer anything"));
    expect(res.status).toBe(503);
  });

  it("challenges with the pricebook-edit metadata URL when on", async () => {
    vi.stubEnv("MCP_PRICEBOOK_EDIT_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://abc.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
    const res = await POST(rpc(LIST));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource/api/mcp/pricebook-edit"'
    );
  });

  it("serves its own protected-resource metadata", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://abc.supabase.co");
    const res = metadataGET(new Request("https://ops.example.com/.well-known/oauth-protected-resource/api/mcp/pricebook-edit"));
    expect(await res.json()).toMatchObject({ resource: "https://ops.example.com/api/mcp/pricebook-edit", resource_name: PRICEBOOK_EDIT_RESOURCE.name });
  });

  it("passes the verified caller to the server, which refuses anyone not on the editors list", async () => {
    const verify = async () => ({ sub: "not-dave", role: "authenticated", client_id: "c1" });
    const res = await serveMcp(
      rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "find_items", arguments: { query: "pex" } } }, "Bearer ok"),
      {
        verify,
        resource: PRICEBOOK_EDIT_RESOURCE,
        createServer: (caller) =>
          createPricebookEditMcpServer(editorDeps(), caller.userId),
      }
    );
    const body = (await readRpcBody(res)) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toBe(NOT_EDITOR_TEXT);
  });

  describe("speaks both MCP eras", () => {
    const TOOLS = [
      "find_items", "list_categories", "recent_changes", "check_write_access", "preview_material_changes",
      "apply_material_changes", "add_material", "request_service_changes", "undo_change",
    ];
    const URL_ = "https://ops.example.com/api/mcp/pricebook-edit";

    /** A fetch that sends every request straight to serveMcpModern, with a signed-in Dave, and records the log lines. */
    function served(lines: Array<Record<string, unknown>>) {
      return async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", "Bearer ok");
        return serveMcp(new Request(String(input instanceof Request ? input.url : input), { ...init, headers }), {
          verify: async () => ({ sub: DAVE, role: "authenticated", client_id: "chatgpt" }),
          resource: PRICEBOOK_EDIT_RESOURCE,
          createServer: (caller) => createPricebookEditMcpServer(editorDeps(), caller.userId),
          log: (l) => void lines.push(l),
        });
      };
    }

    it("a 2026-07-28 client (ChatGPT in a chat) discovers the server, lists all nine tools and calls one", async () => {
      const lines: Array<Record<string, unknown>> = [];
      // Pinned: the modern era only, no fallback, so this fails loudly if the server can't speak 2026-07-28.
      const client = new ModernClient({ name: "chat", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
      await client.connect(new ModernHttp(new URL(URL_), { fetch: served(lines) }));
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(TOOLS);
      const r = await client.callTool({ name: "list_categories", arguments: {} });
      expect(r.isError).not.toBe(true);
      await client.close();
      expect(lines.some((l) => (l.methods as string[]).includes("tools/list") && l.status === 200)).toBe(true);
      // The modern protocol, not a fallback: no initialize handshake at all.
      expect(lines.flatMap((l) => l.methods as string[])).not.toContain("initialize");
    });

    it("a 2025-era client (ChatGPT installing the app) still initializes and lists all nine tools", async () => {
      const lines: Array<Record<string, unknown>> = [];
      const client = new LegacyClient({ name: "install", version: "1" });
      await client.connect(new LegacyHttp(new URL(URL_), { fetch: served(lines) }));
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(TOOLS);
      await client.close();
      expect(lines.find((l) => (l.methods as string[]).includes("tools/list"))).toMatchObject({ status: 200, listed: TOOLS });
    });
  });

  it("allows only POST", async () => {
    expect((await GET()).status).toBe(405);
    expect((await DELETE()).status).toBe(405);
  });
});

function editorDeps() {
  const hcp = fakeWriter([]);
  const mem = memoryStore();
  const next = ids();
  return {
    edit: { store: mem.store, writer: hcp.writer, loadItems: async () => hcp.all(), now: () => NOW, newId: next },
    service: { store: mem.store, slack: fakeSlack().port, channelId: "C_PB", loadItems: async () => hcp.all(), now: () => NOW, newId: next, nameOf: () => "Dave" },
    editors: new Map([[DAVE, "Dave"]]),
    listCategories: async () => [],
    serviceConfigMissing: () => null,
  };
}
