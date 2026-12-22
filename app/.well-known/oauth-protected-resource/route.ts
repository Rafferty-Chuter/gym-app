/**
 * GET /.well-known/oauth-protected-resource — the same metadata at the
 * root form, for clients that look there before the path-suffixed one (C1).
 */

import { metadataResponse } from "@/lib/server/connectorMetaRoute";

export const runtime = "nodejs";

export function GET(request: Request): Response {
  return metadataResponse(request);
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "*" } });
}
