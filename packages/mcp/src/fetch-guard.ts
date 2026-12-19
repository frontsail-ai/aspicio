// The SSRF guard for URL sources (INV-5, AGT-7): which addresses are local,
// and a fetch whose connection can only reach an address that is not.
//
// An MCP tool is driven by a model that may be acting on untrusted input, so
// "describe the drawing at http://169.254.169.254/…" must not turn this
// server into a LAN/localhost probe. Refusing a host that is *written* as a
// local address is not enough: `http://localtest.me/` is a public name that
// resolves to 127.0.0.1, and a name the caller controls can resolve to
// anything. So the address a name resolves to is checked too — and the
// connection is made to that same address. Checking first and letting
// `fetch` resolve the name again would leave a gap: a DNS server can answer
// "public" to the check and "127.0.0.1" a moment later (rebinding).
//
// Mirrors apps/api's guard (src/fetch.ts + src/pinned-fetch.ts) —
// consolidating both into one shared module is a noted follow-up.
import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress, LookupOptions } from "node:dns";
import type { LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/** What a refused address is answered with, by name or by resolution. */
export const REFUSED_ADDRESS = "refusing to fetch a private or loopback address";
const REFUSED_ADDRESS_CODE = "ELOCALADDRESS";

/** The part of a `Response` the guard reads — any fetch implementation's fits. */
export interface FetchedResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** How a guarded fetch reaches the network. */
export type FetchUrl = (url: string, init: { redirect: "manual" }) => Promise<FetchedResponse>;

/**
 * Is this a loopback / link-local / private address? The one definition of
 * "local" here: applied to a URL's host as written, and to every address a
 * name resolves to.
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0") return true;
  if (h.includes(":")) {
    // IPv6: loopback/unspecified/IPv4-mapped (all canonicalize to a "::"
    // prefix), unique-local fc00::/7, and link-local fe80::/10.
    return h.startsWith("::") || /^(fc|fd)/.test(h) || /^fe[89ab]/.test(h) || /^0+:/.test(h);
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return (
    a === 127 ||
    a === 10 ||
    a === 0 ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    // 100.64.0.0/10, the shared address space carriers and clouds use inside.
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Did the connector refuse because the name resolved locally? The refusal
 *  arrives wrapped — `fetch` reports "fetch failed" with a cause. */
export function isRefusedAddress(err: unknown): boolean {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e)
    if (e.code === REFUSED_ADDRESS_CODE) return true;
  return false;
}

/** `dns.lookup`, in the one shape this module calls it. */
export type Resolve = (
  hostname: string,
  options: LookupOptions & { all: true },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

/**
 * A `dns.lookup` replacement for a socket: resolve, refuse local answers,
 * return what was checked. One local answer among several refuses the lot.
 */
export function guardedLookup(
  resolve: Resolve,
  isLocal: (address: string) => boolean,
): LookupFunction {
  return (hostname, options, callback) => {
    // A failed lookup carries no address; the socket reads only the error.
    const fail = callback as (err: NodeJS.ErrnoException) => void;
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return fail(err);
      if (addresses.length === 0 || addresses.some(({ address }) => isLocal(address))) {
        const refusal: NodeJS.ErrnoException = new Error(REFUSED_ADDRESS);
        refusal.code = REFUSED_ADDRESS_CODE;
        return fail(refusal);
      }
      // Answer in the shape the socket asked for: every address, or the first.
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

/** A fetch that connects only to addresses `isLocal` has cleared. */
export function createPinnedFetch({
  resolve = dnsLookup as Resolve,
  isLocal = isPrivateHost,
}: { resolve?: Resolve; isLocal?: (address: string) => boolean } = {}): FetchUrl {
  const dispatcher = new Agent({ connect: { lookup: guardedLookup(resolve, isLocal) } });
  return (url, init) => undiciFetch(url, { ...init, dispatcher });
}

/** The connector the server uses. */
export const pinnedFetch: FetchUrl = createPinnedFetch();
