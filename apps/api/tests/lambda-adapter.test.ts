import { expect, test } from "vite-plus/test";
import { fromBase64, toBase64 } from "../src/base64.ts";
import {
  type GatewayEvent,
  MAX_RESULT_BYTES,
  RESPONSE_TOO_LARGE,
  toRequest,
  toResult,
} from "../src/lambda-adapter.ts";

/** A payload-2.0 event as API Gateway sends it, with the fields we read. */
function event(overrides: Partial<GatewayEvent> & { method?: string } = {}): GatewayEvent {
  const { method = "GET", ...rest } = overrides;
  return {
    rawPath: "/health",
    rawQueryString: "",
    headers: { host: "aspicio-api.frontsail.app", accept: "*/*" },
    requestContext: {
      domainName: "aspicio-api.frontsail.app",
      http: { method, sourceIp: "203.0.113.9" },
    },
    ...rest,
  };
}

test("base64 round-trips every byte value, across the chunk boundary", () => {
  const bytes = new Uint8Array(0x8000 * 2 + 7).map((_, i) => i % 256);
  expect(fromBase64(toBase64(bytes))).toEqual(bytes);
});

test("a GET becomes a Request on the public host, query intact", async () => {
  const req = toRequest(
    event({ rawPath: "/render", rawQueryString: "src=https%3A%2F%2Fx.test%2Fa.dxf&width=800" }),
  );
  expect(req.method).toBe("GET");
  // The public host, not the gateway's internal one: the API builds links
  // and its OpenAPI `servers` entry from this origin.
  expect(req.url).toBe(
    "https://aspicio-api.frontsail.app/render?src=https%3A%2F%2Fx.test%2Fa.dxf&width=800",
  );
  expect(new URL(req.url).searchParams.get("src")).toBe("https://x.test/a.dxf");
  expect(req.headers.get("accept")).toBe("*/*");
  expect(req.body).toBeNull();
});

test("behind the edge the Request is built on the public host, not the gateway's own", () => {
  const forwarded = event({ rawPath: "/openapi.json" });
  forwarded.requestContext.domainName = "abc123.execute-api.ca-central-1.amazonaws.com";
  expect(toRequest(forwarded).url).toBe(
    "https://abc123.execute-api.ca-central-1.amazonaws.com/openapi.json",
  );
  expect(toRequest(forwarded, "aspicio-api.frontsail.app").url).toBe(
    "https://aspicio-api.frontsail.app/openapi.json",
  );
});

test("the edge's own headers stop at the adapter and never reach the handler", () => {
  const req = toRequest(
    event({
      headers: {
        accept: "*/*",
        "x-aspicio-edge-key": "the-key",
        "x-aspicio-viewer": "198.51.100.7",
        "cloudfront-viewer-country": "CA",
        "CloudFront-Viewer-Address": "198.51.100.7:4711",
        "x-custom": "kept",
      },
    }),
  );
  expect([...req.headers.keys()].sort()).toEqual(["accept", "x-custom"]);
});

test("a binary upload arrives base64-encoded and is decoded byte for byte", async () => {
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x80]);
  const req = toRequest(
    event({
      method: "POST",
      rawPath: "/describe-pdf",
      headers: { "content-type": "application/pdf" },
      body: toBase64(pdf),
      isBase64Encoded: true,
    }),
  );
  expect(req.method).toBe("POST");
  expect(new Uint8Array(await req.arrayBuffer())).toEqual(pdf);
});

test("a text body (an MCP message, inline DXF) passes through as sent", async () => {
  const message = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  const req = toRequest(
    event({
      method: "POST",
      rawPath: "/mcp",
      headers: { "content-type": "application/json" },
      body: message,
      isBase64Encoded: false,
    }),
  );
  expect(await req.text()).toBe(message);
  expect(req.headers.get("content-type")).toBe("application/json");
});

test("a JSON response is returned as text, status and headers kept", async () => {
  const result = await toResult(
    new Response('{"status":"ok"}', {
      status: 429,
      headers: { "content-type": "application/json; charset=utf-8", "retry-after": "60" },
    }),
  );
  expect(result).toEqual({
    statusCode: 429,
    headers: { "content-type": "application/json; charset=utf-8", "retry-after": "60" },
    body: '{"status":"ok"}',
    isBase64Encoded: false,
  });
});

test("an SVG is text; a PNG is base64", async () => {
  const svg = await toResult(
    new Response("<svg/>", { headers: { "content-type": "image/svg+xml; charset=utf-8" } }),
  );
  expect(svg.isBase64Encoded).toBe(false);
  expect(svg.body).toBe("<svg/>");

  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  const png = await toResult(new Response(bytes, { headers: { "content-type": "image/png" } }));
  expect(png.isBase64Encoded).toBe(true);
  expect(fromBase64(png.body)).toEqual(bytes);
});

test("a redirect and an empty reply keep their status with an empty body", async () => {
  const redirect = await toResult(
    new Response(null, { status: 307, headers: { location: "/render-pdf?src=x" } }),
  );
  expect(redirect.statusCode).toBe(307);
  expect(redirect.headers.location).toBe("/render-pdf?src=x");
  expect(redirect.body).toBe("");
});

test("a response over the platform limit becomes a 413 the caller can act on (AGT-5)", async () => {
  // Without this the platform drops the response and the caller sees an
  // opaque gateway error. A PNG of 4.6 MB is over the limit once encoded.
  const png = new Uint8Array(4_600_000);
  const result = await toResult(new Response(png, { headers: { "content-type": "image/png" } }));
  expect(result.statusCode).toBe(413);
  expect(result.isBase64Encoded).toBe(false);
  expect(JSON.parse(result.body)).toEqual({ error: RESPONSE_TOO_LARGE });
  expect(result.headers["content-type"]).toContain("application/json");
  // A browser caller must be able to read the error.
  expect(result.headers["access-control-allow-origin"]).toBe("*");
});

test("the limit is measured on the serialized result, not the body length", async () => {
  // Every `"` costs two bytes once the result is JSON: a text body under the
  // limit by length is over it on the wire.
  const quotes = '"'.repeat(Math.floor(MAX_RESULT_BYTES * 0.6));
  const over = await toResult(new Response(quotes, { headers: { "content-type": "text/plain" } }));
  expect(over.statusCode).toBe(413);

  // And one comfortably inside it goes through untouched.
  const fine = "a".repeat(Math.floor(MAX_RESULT_BYTES * 0.6));
  const ok = await toResult(new Response(fine, { headers: { "content-type": "text/plain" } }));
  expect(ok.statusCode).toBe(200);
  expect(ok.body.length).toBe(fine.length);
});

test("an event stream is refused, not read: it has no end to wait for", async () => {
  // The body below never closes. Reading it to the end is the bug that
  // crashed production; the adapter must answer without doing so.
  let cancelled = false;
  const endless = new ReadableStream({ start() {}, cancel: () => void (cancelled = true) });
  const result = await toResult(
    new Response(endless, { headers: { "content-type": "text/event-stream" } }),
  );
  expect(result.statusCode).toBe(501);
  expect(JSON.parse(result.body)).toEqual({ error: "this host cannot serve a streamed response" });
  // The stream is released, not left dangling.
  expect(cancelled).toBe(true);
});
