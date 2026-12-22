// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The connector's HTTP route (C1) as Claude reaches it: the 401 challenge
 * that starts the sign-in, and a signed-in MCP exchange over the stateless
 * Streamable HTTP transport. The token check and database are stood in for.
 */

const auth = vi.hoisted(() => ({ valid: true }));

vi.mock("@/lib/server/connector", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/connector")>();
  return {
    ...real,
    connectorConfig: () => ({ url: "https://ref.supabase.co", anonKey: "anon" }),
    verifyToken: async (_cfg: unknown, token: string) => (auth.valid ? { token, clientId: "claude", scopes: [], extra: { userId: "user-1" } } : null),
    userClient: () => ({}),
    loadRows: async () => ({ rows: [], syncedAt: null }),
    pushRows: async () => 0,
  };
});

const { POST } = await import("@/app/api/mcp/route");
const { GET: metadata } = await import("@/app/.well-known/oauth-protected-resource/api/mcp/route");

const URL_ = "https://liftworks.example/api/mcp";

function rpc(body: unknown, token: string | null = "a-token"): Request {
  return new Request(URL_, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };

beforeEach(() => {
  auth.valid = true;
});

describe("/api/mcp", () => {
  it("answers no token with 401 and points at the resource metadata", async () => {
    const res = await POST(rpc(INIT, null));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://liftworks.example/.well-known/oauth-protected-resource/api/mcp"');
  });

  it("answers a bad token with invalid_token", async () => {
    auth.valid = false;
    const res = await POST(rpc(INIT));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer error="invalid_token"/);
  });

  it("serves metadata naming Supabase Auth as the authorization server", async () => {
    const res = metadata(new Request("https://liftworks.example/.well-known/oauth-protected-resource/api/mcp"));
    expect(await res.json()).toMatchObject({ resource: URL_, authorization_servers: ["https://ref.supabase.co/auth/v1"], bearer_methods_supported: ["header"] });
  });

  it("initialises and lists tools for a signed-in caller, as JSON", async () => {
    const init = await POST(rpc(INIT));
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toMatch(/application\/json/);
    const initBody = (await init.json()) as { result: { serverInfo: { name: string }; instructions: string } };
    expect(initBody.result.serverInfo.name).toBe("liftworks");
    expect(initBody.result.instructions).toMatch(/get_summary/);

    const list = await POST(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));
    const listBody = (await list.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listBody.result.tools.map((t) => t.name)).toContain("log_food");

    const call = await POST(rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_days", arguments: { from: "2026-12-21", to: "2026-12-21" } } }));
    const callBody = (await call.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(callBody.result.content[0].text).days).toHaveLength(1);
  });
});
