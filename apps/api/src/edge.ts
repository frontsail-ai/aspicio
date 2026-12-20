// Who is calling, when the hosted API may sit behind a CDN edge.
//
// The edge (CloudFront, configured in frontsail-apps:
// infra/catchall/aspicio-api.tf) stamps every request it forwards with two
// headers: a key that proves the request came through it, and the caller's
// address as the edge saw it. Behind the edge the gateway's own view of the
// caller is the edge's address, so the per-client rate limit (AGT-4) has to
// key on the stamped one — but only when the key proves who stamped it.
// Anyone can reach the gateway directly and send both headers themselves.
//
// The function is configured with hashes of the accepted keys, not the keys:
// its settings are readable by this repo's deploy role, and a hash is no use
// to a reader. A list, so a key can be rotated without a window of errors.
//
// Pure, so it is unit tested; lambda.ts wires it to the environment.
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { GatewayEvent } from "./lambda-adapter.ts";

/** Set by the edge on every request, overwriting whatever the caller sent. */
export const EDGE_KEY_HEADER = "x-aspicio-edge-key";
export const EDGE_VIEWER_HEADER = "x-aspicio-viewer";

export interface EdgeConfig {
  /** SHA-256 digests (hex) of the keys the edge may present. */
  keyHashes: string[];
  /** Refuse requests that did not come through the edge. */
  enforce: boolean;
  /** The host the API is published under; required once a key is accepted. */
  publicHost?: string;
}

export type Caller =
  /** Came through the edge: its word on the caller's address is trusted. */
  | { kind: "edge"; client: string; host: string }
  /** Came straight to the gateway, which is allowed while enforcement is off. */
  | { kind: "direct"; client: string; host: string }
  /** Came straight to the gateway after enforcement was switched on. */
  | { kind: "refused"; publicHost?: string }
  /** The edge and the function disagree about their own setup. */
  | { kind: "misconfigured"; reason: string };

/** Read the three settings; unset means the API is not behind an edge. */
export function edgeConfig(env: Record<string, string | undefined>): EdgeConfig {
  return {
    keyHashes: (env.EDGE_KEY_HASHES ?? "")
      .split(",")
      .map((hash) => hash.trim().toLowerCase())
      .filter((hash) => hash !== ""),
    enforce: env.EDGE_ENFORCE === "1",
    publicHost: env.PUBLIC_HOST || undefined,
  };
}

function keyIsAccepted(key: string | undefined, keyHashes: string[]): boolean {
  // No key, or no list, never matches — an unset setting must not turn an
  // absent header into a pass.
  if (!key || keyHashes.length === 0) return false;
  const presented = createHash("sha256").update(key).digest();
  let accepted = false;
  // Every entry is compared, in constant time, whichever one matches.
  for (const hash of keyHashes) {
    const expected = Buffer.from(hash, "hex");
    if (expected.length === presented.length && timingSafeEqual(expected, presented))
      accepted = true;
  }
  return accepted;
}

export function identifyCaller(event: GatewayEvent, config: EdgeConfig): Caller {
  if (config.enforce && config.keyHashes.length === 0)
    return { kind: "misconfigured", reason: "enforcement is on with no accepted key" };

  if (keyIsAccepted(event.headers?.[EDGE_KEY_HEADER], config.keyHashes)) {
    // The key is proven, so anything missing from here on is our own setup
    // being wrong. Fail rather than guess: falling back to the gateway's
    // view would key every caller on the edge's address.
    const client = event.headers?.[EDGE_VIEWER_HEADER];
    if (!client || isIP(client) === 0)
      return { kind: "misconfigured", reason: "the edge sent no usable caller address" };
    if (!config.publicHost)
      return { kind: "misconfigured", reason: "a key is accepted but PUBLIC_HOST is not set" };
    return { kind: "edge", client, host: config.publicHost };
  }

  if (config.enforce) return { kind: "refused", publicHost: config.publicHost };

  return {
    kind: "direct",
    // Set by the gateway from the connection, not from a header: a caller
    // cannot forge it.
    client: event.requestContext.http.sourceIp,
    host: event.requestContext.domainName,
  };
}
