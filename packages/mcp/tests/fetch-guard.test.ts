import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  createPinnedFetch,
  guardedLookup,
  isPrivateHost,
  REFUSED_ADDRESS,
  type Resolve,
} from "../src/fetch-guard.ts";
import { loadDrawing } from "../src/tools.ts";

// The SSRF guard's second half (INV-5): the address a name RESOLVES to must
// not be local, and the connection must go to the address that was checked.
// The host as written is covered in tools.test.ts; on its own it lets
// `http://localtest.me/` reach 127.0.0.1.

const DXF = [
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

/** A resolver that answers from a table, recording what it is asked. */
function resolverFor(table: Record<string, string[]>) {
  const asked: string[] = [];
  const resolve: Resolve = (hostname, _options, callback) => {
    asked.push(hostname);
    callback(
      null,
      (table[hostname] ?? []).map((address) => ({
        address,
        family: address.includes(":") ? 6 : 4,
      })),
    );
  };
  return { resolve, asked };
}

const refusal = (table: Record<string, string[]>, hostname: string) =>
  new Promise<NodeJS.ErrnoException | null>((done) =>
    guardedLookup(resolverFor(table).resolve, isPrivateHost)(hostname, { all: true }, (err) =>
      done(err),
    ),
  );

test("a name that resolves to a local address is refused, whatever the kind of local", async () => {
  for (const address of [
    "127.0.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "169.254.169.254",
    "10.1.2.3",
    "172.20.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "fd00::1",
    "fe80::1",
  ])
    expect(
      (await refusal({ "rebind.example": [address] }, "rebind.example"))?.message,
      address,
    ).toBe(REFUSED_ADDRESS);
  // One local answer among public ones refuses the whole name.
  expect(
    (await refusal({ "mixed.example": ["93.184.215.14", "127.0.0.1"] }, "mixed.example"))?.message,
  ).toBe(REFUSED_ADDRESS);
  // And a public one passes.
  expect(await refusal({ "drawings.example": ["93.184.215.14"] }, "drawings.example")).toBeNull();
});

let port = 0;
let hits = 0;
const server = createServer((_req, res) => {
  hits += 1;
  res.writeHead(200, { "content-type": "application/dxf" }).end(DXF);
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
  // the injected resolver. The policy is off here because the only server a
  // test can reach IS on loopback; the next test switches it back on.
  const { resolve, asked } = resolverFor({ "drawings.test": ["127.0.0.1"] });
  hits = 0;
  const bytes = await loadDrawing(
    `http://drawings.test:${port}/a.dxf`,
    createPinnedFetch({ resolve, isLocal: () => false }),
  );
  expect(new TextDecoder().decode(bytes)).toBe(DXF);
  expect(hits).toBe(1);
  expect(asked).toEqual(["drawings.test"]);
});

test("a public-looking name that resolves to loopback never reaches the server", async () => {
  const { resolve } = resolverFor({ "drawings.test": ["127.0.0.1"] });
  hits = 0;
  await expect(
    loadDrawing(`http://drawings.test:${port}/a.dxf`, createPinnedFetch({ resolve })),
  ).rejects.toThrow(REFUSED_ADDRESS);
  expect(hits).toBe(0);
});
