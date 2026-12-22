/**
 * The connector's protected-resource metadata (RFC 9728, C1): what Claude
 * reads after a 401 to learn that this MCP server takes tokens from
 * Supabase Auth's OAuth 2.1 server. Addresses are built from the request,
 * so a preview deployment points at itself.
 */

import { authIssuer, type ConnectorConfig } from "@/lib/server/connector";

/** The MCP endpoint's path. */
export const MCP_PATH = "/api/mcp";

function origin(request: Request): string {
  return new URL(request.url).origin;
}

/** The resource identifier: the MCP endpoint's full URL. */
export function resourceUrl(request: Request): string {
  return `${origin(request)}${MCP_PATH}`;
}

/** Where the metadata is served for the MCP endpoint (the path-suffixed well-known form). */
export function resourceMetadataUrl(request: Request): string {
  return `${origin(request)}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

/** The metadata document. */
export function resourceMetadata(request: Request, cfg: ConnectorConfig) {
  return {
    resource: resourceUrl(request),
    authorization_servers: [authIssuer(cfg)],
    bearer_methods_supported: ["header"],
    scopes_supported: ["email"],
    resource_name: "Liftworks",
  };
}
