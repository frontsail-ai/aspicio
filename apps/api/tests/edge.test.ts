import { createHash } from "node:crypto";
import { expect, test } from "vite-plus/test";
import {
  EDGE_KEY_HEADER,
  EDGE_VIEWER_HEADER,
  type EdgeConfig,
  edgeConfig,
  identifyCaller,
} from "../src/edge.ts";
import { type GatewayEvent, toRefusal } from "../src/lambda-adapter.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const KEY = "the-key-the-edge-holds";
const VIEWER = "198.51.100.7";
/** What the gateway reports for a request the edge forwarded. */
const GATEWAY_HOST = "abc123.execute-api.ca-central-1.amazonaws.com";
const EDGE_ADDRESS = "203.0.113.9";

const behindEdge: EdgeConfig = {
  keyHashes: [sha256(KEY)],
  enforce: false,
  publicHost: "aspicio-api.frontsail.app",
};

function event(headers: Record<string, string | undefined> = {}): GatewayEvent {
  return {
    rawPath: "/describe",
    headers,
    requestContext: {
      domainName: GATEWAY_HOST,
      http: { method: "POST", sourceIp: EDGE_ADDRESS },
    },
  };
}

const stamped = (key: string, viewer?: string) =>
  event({ [EDGE_KEY_HEADER]: key, [EDGE_VIEWER_HEADER]: viewer });

test("AGT-4: with no edge configured, the gateway's view of the caller stands", () => {
  const config = edgeConfig({});
  expect(config).toEqual({ keyHashes: [], enforce: false, publicHost: undefined });
  // Both headers present and plausible: without a configured key they are
  // just something a caller sent.
  expect(identifyCaller(stamped(KEY, VIEWER), config)).toEqual({
    kind: "direct",
    client: EDGE_ADDRESS,
    host: GATEWAY_HOST,
  });
});

test("AGT-4: a request carrying the edge's key is limited by the address the edge saw", () => {
  expect(identifyCaller(stamped(KEY, VIEWER), behindEdge)).toEqual({
    kind: "edge",
    client: VIEWER,
    host: "aspicio-api.frontsail.app",
  });
});

test("an IPv6 caller address is accepted", () => {
  const caller = identifyCaller(stamped(KEY, "2001:db8::17"), behindEdge);
  expect(caller).toMatchObject({ kind: "edge", client: "2001:db8::17" });
});

test("AGT-4: a caller cannot forge the address by sending the header without the key", () => {
  for (const key of [undefined, "", "a-guess"]) {
    const caller = identifyCaller(
      event({ [EDGE_KEY_HEADER]: key, [EDGE_VIEWER_HEADER]: "192.0.2.200" }),
      behindEdge,
    );
    // Enforcement is off, so the call is served — keyed on what the gateway
    // saw, not on what the caller claimed.
    expect(caller).toEqual({ kind: "direct", client: EDGE_ADDRESS, host: GATEWAY_HOST });
  }
});

test("an empty key header never matches, even against the hash of an empty key", () => {
  const config: EdgeConfig = { ...behindEdge, keyHashes: [sha256("")] };
  expect(identifyCaller(stamped("", VIEWER), config).kind).toBe("direct");
});

test("during a rotation both the old and the new key are accepted", () => {
  const config: EdgeConfig = { ...behindEdge, keyHashes: [sha256("old-key"), sha256("new-key")] };
  expect(identifyCaller(stamped("old-key", VIEWER), config).kind).toBe("edge");
  expect(identifyCaller(stamped("new-key", VIEWER), config).kind).toBe("edge");
  expect(identifyCaller(stamped(KEY, VIEWER), config).kind).toBe("direct");
});

test("with enforcement on, a call that skipped the edge is refused with a 403", () => {
  const config: EdgeConfig = { ...behindEdge, enforce: true };
  for (const request of [event(), stamped("a-guess", VIEWER)]) {
    const caller = identifyCaller(request, config);
    expect(caller).toEqual({ kind: "refused", publicHost: "aspicio-api.frontsail.app" });
    const refusal = toRefusal(caller)!;
    expect(refusal.statusCode).toBe(403);
    expect(JSON.parse(refusal.body).error).toContain("https://aspicio-api.frontsail.app");
  }
  // The edge's own requests are unaffected.
  expect(identifyCaller(stamped(KEY, VIEWER), config).kind).toBe("edge");
});

test("a proven key with no usable caller address is a misconfiguration, not a guess", () => {
  for (const viewer of [undefined, "", "not-an-address", "198.51.100.7:4711"]) {
    const caller = identifyCaller(stamped(KEY, viewer), behindEdge);
    expect(caller.kind).toBe("misconfigured");
    const refusal = toRefusal(caller)!;
    expect(refusal.statusCode).toBe(500);
    // Nothing about the setup leaks to the caller.
    expect(refusal.body).not.toContain("address");
  }
});

test("a proven key without PUBLIC_HOST is a misconfiguration", () => {
  const config: EdgeConfig = { ...behindEdge, publicHost: undefined };
  expect(identifyCaller(stamped(KEY, VIEWER), config).kind).toBe("misconfigured");
});

test("enforcement with no accepted key refuses to pretend it is protecting anything", () => {
  const config = edgeConfig({ EDGE_ENFORCE: "1", EDGE_KEY_HASHES: "" });
  expect(identifyCaller(stamped(KEY, VIEWER), config).kind).toBe("misconfigured");
  expect(identifyCaller(event(), config).kind).toBe("misconfigured");
});

test("the settings parse a comma-separated list and ignore blanks and case", () => {
  const config = edgeConfig({
    EDGE_KEY_HASHES: ` ${sha256("a").toUpperCase()} ,, ${sha256("b")} `,
    EDGE_ENFORCE: "1",
    PUBLIC_HOST: "aspicio-api.frontsail.app",
  });
  expect(config).toEqual({
    keyHashes: [sha256("a"), sha256("b")],
    enforce: true,
    publicHost: "aspicio-api.frontsail.app",
  });
  // Only "1" switches enforcement on.
  expect(edgeConfig({ EDGE_ENFORCE: "true" }).enforce).toBe(false);
});

test("a caller that was let through has no refusal", () => {
  expect(toRefusal(identifyCaller(stamped(KEY, VIEWER), behindEdge))).toBeUndefined();
  expect(toRefusal(identifyCaller(event(), behindEdge))).toBeUndefined();
});
