// AWS Lambda entry, behind an API Gateway HTTP API — the same thin shim shape
// as dev.ts: the platform pieces (native resvg, the built widget, the
// per-client rate limit) wired around the platform-free handler.
//
// The infrastructure is not in this repo: the function, the gateway and the
// domain are Terraform in frontsail-apps (infra/catchall/aspicio-api.tf).
// Two platform limits shape what this entry can do, and lambda-adapter.ts
// and handler.ts each own one: a response over 6 MB is refused (answered
// here as a 413), and a request over 6 MB never arrives (hence the 4 MB
// upload cap).
//
// Log nothing about a request here — no address, no URL, no body. The
// privacy page (apps/demo/public/privacy) promises that the service keeps
// neither, and this function's log group is the only place it could.
import { Resvg } from "@resvg/resvg-js";
import widgetHtml from "../../widget/dist/widget.html?raw";
import { handleRequest, type RenderPng } from "./handler.ts";
import { type GatewayEvent, type GatewayResult, toRequest, toResult } from "./lambda-adapter.ts";
import { pinnedFetch } from "./pinned-fetch.ts";
import { createRateLimiter } from "./rate-limit.ts";

const renderPng: RenderPng = async (svg, width) =>
  new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().asPng();

// 60 requests a minute per client, the limit this API has always had
// (AGT-4). Module scope: one limiter for the life of the function instance.
const limiter = createRateLimiter({ limit: 60, windowMs: 60_000 });

export async function handler(event: GatewayEvent): Promise<GatewayResult> {
  // Set by the gateway from the connection, not from a header: a client
  // cannot forge it.
  const client = event.requestContext.http.sourceIp;
  const response = await handleRequest(
    toRequest(event),
    renderPng,
    async () => limiter.allow(client),
    widgetHtml,
    // `src` URLs connect only to addresses the SSRF guard has checked.
    pinnedFetch,
  );
  return toResult(response);
}
