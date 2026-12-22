/** The metadata routes' shared reply (C1): JSON, open to any origin, cached for an hour. */

import { connectorConfig } from "@/lib/server/connector";
import { resourceMetadata } from "@/lib/server/connectorMeta";

export function metadataResponse(request: Request): Response {
  const cfg = connectorConfig();
  if (!cfg) return Response.json({ error: "not_configured" }, { status: 503 });
  return Response.json(resourceMetadata(request, cfg), {
    headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" },
  });
}
