import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { LookupAddress } from "node:dns";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  fetchDrawing,
  HttpError,
  isPrivateHost,
  REFUSED_ADDRESS,
  REFUSED_ADDRESS_CODE,
} from "../src/fetch.ts";
import { handleRequest } from "../src/handler.ts";
import { createPinnedFetch, guardedLookup, type Resolve } from "../src/pinned-fetch.ts";

// The SSRF guard, second half (AGT-4, INV-5): the address a name RESOLVES to
// must not be local, and the connection must go to the address that was
// checked. The first half — the host as written — is covered in
// handler.test.ts; on its own it lets `http://localtest.me/` reach 127.0.0.1.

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

/** A resolver that answers from a table, counting how often it is asked. */
function resolverFor(table: Record<string, string[]>) {
  const asked: string[] = [];
  const resolve: Resolve = (hostname, _options, callback) => {
    asked.push(hostname);
    const answers = table[hostname];
    if (!answers) {
      const missing: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      missing.code = "ENOTFOUND";
      return callback(missing, []);
    }
    callback(
      null,
      answers.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    );
  };
  return { resolve, asked };
}

/** Run a guarded lookup and return what the socket would be told. */
function lookupOnce(
  table: Record<string, string[]>,
  hostname: string,
  all: boolean,
): Promise<{ err: NodeJS.ErrnoException | null; address?: string | LookupAddress[] }> {
  const lookup = guardedLookup(resolverFor(table).resolve, isPrivateHost);
  return new Promise((done) => lookup(hostname, { all }, (err, address) => done({ err, address })));
}

test("a name that resolves to a public address is passed through, in the shape asked for", async () => {
  const table = { "drawings.example": ["93.184.215.14"] };
  expect(await lookupOnce(table, "drawings.example", false)).toEqual({
    err: null,
    address: "93.184.215.14",
  });
  expect(await lookupOnce(table, "drawings.example", true)).toEqual({
    err: null,
    address: [{ address: "93.184.215.14", family: 4 }],
  });
});

test("a name that resolves to a local address is refused, whatever the kind of local", async () => {
  const local = {
    loopback: "127.0.0.1",
    "loopback, IPv6": "::1",
    "loopback, IPv4-mapped": "::ffff:127.0.0.1",
    "cloud metadata": "169.254.169.254",
    "private 10/8": "10.1.2.3",
    "private 172.16/12": "172.20.0.1",
    "private 192.168/16": "192.168.1.1",
    "shared 100.64/10": "100.64.0.1",
    "unique-local IPv6": "fd00::1",
    "link-local IPv6": "fe80::1",
  };
  for (const [kind, address] of Object.entries(local)) {
    const { err } = await lookupOnce({ "rebind.example": [address] }, "rebind.example", true);
    expect(err?.code, kind).toBe(REFUSED_ADDRESS_CODE);
    expect(err?.message, kind).toBe(REFUSED_ADDRESS);
  }
});

test("one local answer among public ones refuses the whole name", async () => {
  // The classic rebinding setup: two A records, and a client that may pick
  // either. There is no honest reason for a drawing host to look like this.
  const { err } = await lookupOnce(
    { "mixed.example": ["93.184.215.14", "127.0.0.1"] },
    "mixed.example",
    true,
  );
  expect(err?.code).toBe(REFUSED_ADDRESS_CODE);
});

test("a name with no answer is refused; a resolver error is passed on as it is", async () => {
  expect((await lookupOnce({ "empty.example": [] }, "empty.example", true)).err?.code).toBe(
    REFUSED_ADDRESS_CODE,
  );
  expect((await lookupOnce({}, "nowhere.example", true)).err?.code).toBe("ENOTFOUND");
});

test("the 100.64/10 shared range is local; its neighbours are not", () => {
  expect(isPrivateHost("100.64.0.1")).toBe(true);
  expect(isPrivateHost("100.127.255.254")).toBe(true);
  expect(isPrivateHost("100.63.255.255")).toBe(false);
  expect(isPrivateHost("100.128.0.1")).toBe(false);
});

// --- against a real server on this machine's loopback ----------------------

let port = 0;
let hits = 0;
const server = createServer((_req, res) => {
  hits += 1;
  res.writeHead(200, { "content-type": "application/dxf" }).end(SAMPLE);
});
beforeAll(async () => {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

test("the pinned fetch connects where the guard's own lookup says, and resolves once", async () => {
  // `drawings.test` exists in no DNS: this only works if the connection uses
  // the resolver we injected. The policy is switched off here, because the
  // only server a test can reach IS on loopback — the next test switches it
  // back on.
  const { resolve, asked } = resolverFor({ "drawings.test": ["127.0.0.1"] });
  const fetchUrl = createPinnedFetch({ resolve, isLocal: () => false });
  hits = 0;
  const bytes = await fetchDrawing(`http://drawings.test:${port}/a.dxf`, undefined, fetchUrl);
  expect(new TextDecoder().decode(bytes)).toBe(SAMPLE);
  expect(hits).toBe(1);
  // One resolution, and the socket used its answer. A check-then-fetch guard
  // resolves twice, and the second answer is the attacker's to choose.
  expect(asked).toEqual(["drawings.test"]);
});

test("a public-looking name that resolves to loopback never reaches the server", async () => {
  // The reported gap, end to end: with the real policy, the same request is
  // refused before a single byte is sent.
  const { resolve } = resolverFor({ "drawings.test": ["127.0.0.1"] });
  const fetchUrl = createPinnedFetch({ resolve });
  hits = 0;
  const refused = await fetchDrawing(
    `http://drawings.test:${port}/a.dxf`,
    undefined,
    fetchUrl,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(HttpError);
  expect((refused as HttpError).status).toBe(400);
  // The same words as a local address written out — and nothing about what
  // was listening there. Before the fix this path reported the local
  // service's HTTP status, which also told a caller which ports were open.
  expect((refused as HttpError).message).toBe(REFUSED_ADDRESS);
  expect(hits).toBe(0);
});

test("a redirect to a name that resolves locally is refused at that hop", async () => {
  // The first hop is honest; the second is where the name turns local. The
  // connector reports that the way a real one does: "fetch failed", with the
  // refusal as its cause.
  const calls: string[] = [];
  const refused = await fetchDrawing("https://cdn.example/a.dxf", undefined, async (url) => {
    calls.push(url);
    if (calls.length === 1)
      return new Response(null, { status: 302, headers: { location: "http://rebind.example/x" } });
    const refusal: NodeJS.ErrnoException = new Error(REFUSED_ADDRESS);
    refusal.code = REFUSED_ADDRESS_CODE;
    throw new TypeError("fetch failed", { cause: refusal });
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(calls).toEqual(["https://cdn.example/a.dxf", "http://rebind.example/x"]);
  expect((refused as HttpError).status).toBe(400);
  expect((refused as HttpError).message).toBe(REFUSED_ADDRESS);
});

test("the HTTP endpoint and the MCP tools both fetch through the connector they are given", async () => {
  // Wiring: a guard that only one surface uses is half a guard (INV-5).
  const { resolve } = resolverFor({ "drawings.test": ["127.0.0.1"] });
  const fetchUrl = createPinnedFetch({ resolve });
  const noPng = async (): Promise<Uint8Array> => new Uint8Array();
  hits = 0;

  const http = await handleRequest(
    new Request(`https://api.test/describe?src=http://drawings.test:${port}/a.dxf`),
    noPng,
    undefined,
    undefined,
    fetchUrl,
  );
  expect(http.status).toBe(400);
  expect(await http.json()).toEqual({ error: REFUSED_ADDRESS });

  const mcp = await handleRequest(
    new Request("https://api.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "describe_dxf",
          arguments: { source: `http://drawings.test:${port}/a.dxf` },
        },
      }),
    }),
    noPng,
    undefined,
    undefined,
    fetchUrl,
  );
  const reply = (await mcp.json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  expect(reply.result.isError).toBe(true);
  expect(reply.result.content[0]!.text).toContain(REFUSED_ADDRESS);
  expect(hits).toBe(0);
});
