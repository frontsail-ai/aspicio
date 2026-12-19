import { expect, test } from "vite-plus/test";
import { handleRequest } from "../src/handler.ts";
import { type GatewayEvent, toRequest, toResult } from "../src/lambda-adapter.ts";

// The deployed path, end to end: a real MCP client speaks to the handler
// THROUGH the Lambda adapter, the way API Gateway delivers its requests.
//
// The other contract tests bridge the client straight to the handler, where a
// streamed response is harmless. On Lambda the adapter must finish every
// response before the function can answer, so a response that never ends is a
// crashed invocation, not a slow one. The client's own requests are the only
// honest list of what the server will be asked — hand-written events covered
// POST and missed the GET every SDK client sends after `initialize`.

const SAMPLE = [
  "0",
  "SECTION",
  "2",
  "ENTITIES",
  "0",
  "LINE",
  "8",
  "WALLS",
  "10",
  "0",
  "20",
  "0",
  "11",
  "10",
  "21",
  "0",
  "0",
  "ENDSEC",
  "0",
  "EOF",
].join("\n");

/** What API Gateway would send for this Request (payload format 2.0). */
async function toEvent(req: Request): Promise<GatewayEvent> {
  const url = new URL(req.url);
  const headers: Record<string, string> = {};
  req.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return {
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers,
    ...(hasBody ? { body: await req.text(), isBase64Encoded: false } : {}),
    requestContext: {
      domainName: url.host,
      http: { method: req.method, sourceIp: "203.0.113.9" },
    },
  };
}

/**
 * A fetch that goes Request → gateway event → handler → gateway result →
 * Response. `answered` records each request once its result exists: a request
 * the adapter never finishes is absent from it, which is the only way a test
 * can see a hang — to the client, a GET that never returns is not an error.
 */
const viaLambda = (answered: string[]) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const event = await toEvent(new Request(input, init));
    const result = await toResult(
      await handleRequest(toRequest(event), async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
    );
    answered.push(`${event.requestContext.http.method} ${event.rawPath} ${result.statusCode}`);
    const noBody = result.statusCode === 202 || result.statusCode === 204;
    return new Response(noBody ? null : result.body, {
      status: result.statusCode,
      headers: result.headers,
    });
  }) as typeof fetch;

test("a real MCP client completes a session through the Lambda adapter (AGT-13)", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const answered: string[] = [];
  const errors: string[] = [];
  const transport = new StreamableHTTPClientTransport(new URL("https://api.test/mcp"), {
    fetch: viaLambda(answered),
  });
  transport.onerror = (error) => errors.push(error.message);
  const client = new Client({ name: "lambda-contract", version: "0" });
  await client.connect(transport);

  const { tools } = await client.listTools();
  expect(tools.length).toBeGreaterThan(0);
  const described = await client.callTool({ name: "describe_dxf", arguments: { source: SAMPLE } });
  expect(described.isError).toBeFalsy();

  // Let the client's background GET (the optional server-to-client stream,
  // opened after `initialize`) reach the server and be answered.
  await new Promise((resolve) => setTimeout(resolve, 200));
  // The GET must have been ANSWERED, and with the protocol's "no stream
  // offered here". On Lambda an unanswered request is a crashed invocation.
  // This line is also the guard on the guard: if the client ever stops
  // sending the GET, it fails instead of silently covering nothing.
  expect(answered).toContain("GET /mcp 405");
  // The client takes a 405 silently; anything else lands in onerror.
  expect(errors).toEqual([]);
  await client.close();
}, 5000);

test("GET /mcp answers 405 with a finite body: this server offers no event stream", async () => {
  const response = await handleRequest(
    new Request("https://api.test/mcp", { headers: { accept: "text/event-stream" } }),
    async () => new Uint8Array(),
  );
  expect(response.status).toBe(405);
  expect(response.headers.get("allow")).toBe("POST, DELETE");
  // Finite: reading it must complete. An open stream here is the crash.
  const body = JSON.parse(await response.text()) as { error: { message: string } };
  expect(body.error.message).toContain("no event stream");
}, 5000);
