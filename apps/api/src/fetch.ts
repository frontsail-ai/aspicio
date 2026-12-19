/**
 * Guarded outbound fetching for caller-supplied DXF URLs, shared by the HTTP
 * endpoints and the remote MCP tools — one copy of the SSRF policy.
 */

export const MAX_BYTES = 8 * 1024 * 1024; // reject drawings larger than 8 MB
/**
 * The cap on a drawing sent as the request body. Lower than MAX_BYTES because
 * the hosting platform (AWS Lambda) refuses a request over 6 MB and carries a
 * binary body base64-encoded, a third larger: about 4.4 MB is the most that
 * can arrive at all. A fetched `src` is not a request body and keeps 8 MB.
 */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What a refused address is answered with, by name or by resolution. */
export const REFUSED_ADDRESS = "refusing to fetch a private or loopback address";
/** Marks the error a connector raises when a name resolves to a local address. */
export const REFUSED_ADDRESS_CODE = "ELOCALADDRESS";

/**
 * How a guarded fetch reaches the network. The default is the platform's
 * `fetch`, which can only be guarded by the host as written. An entry point
 * on a runtime that can do better passes its own (pinned-fetch.ts, on Node),
 * so the address the name resolves to is checked as well.
 */
export type FetchUrl = (
  url: string,
  init: { signal: AbortSignal; redirect: "manual" },
) => Promise<FetchedResponse>;

/** The part of a `Response` the guard reads — any fetch implementation's fits. */
export interface FetchedResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * Is this a loopback / link-local / private address? The one definition of
 * "local" for the SSRF guard: applied to a URL's host as written, and to
 * every address a name resolves to (pinned-fetch.ts). The URL parser has
 * already canonicalized numeric IPv4 forms (decimal, octal, hex) to dotted
 * quads, so matching the parsed hostname covers those.
 *
 * Checking the written host alone is not a guard: a public name can resolve
 * to 127.0.0.1. That half is the connector's job, because only it sees the
 * address that is actually connected to.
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

/** Did a connector refuse this fetch because the name resolved locally? The
 *  refusal arrives wrapped — `fetch` reports "fetch failed" with a cause. */
function isRefusedAddress(err: unknown): boolean {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e)
    if (e.code === REFUSED_ADDRESS_CODE) return true;
  return false;
}

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Parse + protocol + private-host validation, applied to every redirect hop. */
function validateSrcUrl(src: string, base?: URL): URL {
  let url: URL;
  try {
    url = base ? new URL(src, base) : new URL(src);
  } catch {
    throw new HttpError(400, "`src` is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new HttpError(400, "`src` must be an http(s) URL");
  if (isPrivateHost(url.hostname)) throw new HttpError(400, REFUSED_ADDRESS);
  return url;
}

/**
 * Fetch a drawing from a public URL.
 *
 * `tooLarge` words the 413: this runs before the bytes are parsed, so only the
 * caller knows which format its endpoint promised (INV-12).
 */
export async function fetchDrawing(
  src: string,
  tooLarge = "The drawing exceeds the 8 MB limit",
  fetchUrl: FetchUrl = fetch,
): Promise<Uint8Array> {
  let url = validateSrcUrl(src);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    // Follow redirects manually so every hop passes the SSRF guard — a public
    // URL redirecting to a private address must be rejected, not followed.
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetchUrl(url.toString(), { signal: controller.signal, redirect: "manual" });
      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get("location");
        if (!location) throw new HttpError(502, `redirect from ${url} without a location`);
        url = validateSrcUrl(location, url);
        continue;
      }
      if (!res.ok) throw new HttpError(502, `failed to fetch ${url}: HTTP ${res.status}`);
      const declared = Number(res.headers.get("content-length"));
      if (declared > MAX_BYTES) throw new HttpError(413, tooLarge);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > MAX_BYTES) throw new HttpError(413, tooLarge);
      return buf;
    }
    throw new HttpError(502, "too many redirects");
  } catch (err) {
    if (err instanceof HttpError) throw err;
    // A name that resolved to a local address gets the same answer as a
    // local address written out — and nothing about what was behind it.
    if (isRefusedAddress(err)) throw new HttpError(400, REFUSED_ADDRESS);
    throw new HttpError(502, `failed to fetch ${url}: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}
