// The Node half of the SSRF guard (INV-5, AGT-4): a fetch whose connection
// can only reach an address the guard has seen.
//
// fetch.ts refuses a URL whose host is *written* as a local address. That is
// not enough: `http://localtest.me:9001/` is a public name that resolves to
// 127.0.0.1, and a name the caller controls can resolve to anything. So the
// check has to be made on the address the name resolves to — and the
// connection has to be made to that same address. Checking first and then
// letting `fetch` resolve the name again would leave a gap: a DNS server can
// answer "public" to the check and "127.0.0.1" a moment later (rebinding).
//
// The platform's `fetch` cannot do this; it resolves names out of reach. This
// module uses undici's — the same client, as a package — because its Agent
// accepts the lookup function the socket connects with. Our lookup resolves
// the name once, refuses if ANY answer is local, and hands the socket the
// answers it just checked. There is no second resolution to subvert.
import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress, LookupOptions } from "node:dns";
import type { LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { type FetchUrl, isPrivateHost, REFUSED_ADDRESS, REFUSED_ADDRESS_CODE } from "./fetch.ts";

/** `dns.lookup`, in the one shape this module calls it. */
export type Resolve = (
  hostname: string,
  options: LookupOptions & { all: true },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

export interface PinnedFetchOptions {
  /** Name resolution; injected so tests need no DNS. */
  resolve?: Resolve;
  /** The address policy; the default is the guard's own. Tests override it to
   *  prove requests really travel through the pinned connection. */
  isLocal?: (address: string) => boolean;
}

/**
 * A `dns.lookup` replacement for a socket: resolve, refuse local answers,
 * return what was checked.
 *
 * One local answer among several refuses the lot. A name that resolves to
 * both a public and a private address is not a drawing host; it is someone
 * waiting for the client to pick the private one.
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
}: PinnedFetchOptions = {}): FetchUrl {
  const dispatcher = new Agent({ connect: { lookup: guardedLookup(resolve, isLocal) } });
  return (url, init) => undiciFetch(url, { ...init, dispatcher });
}

/** The connector the deployed entry points use. */
export const pinnedFetch: FetchUrl = createPinnedFetch();
