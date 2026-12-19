// Translation between API Gateway's HTTP API (payload format 2.0) and the
// web-standard Request/Response the handler speaks. Pure, so it is unit
// tested; lambda.ts adds the runtime pieces (native resvg, the widget).
import { fromBase64, toBase64 } from "./base64.ts";

/** The fields of a payload-2.0 event this adapter reads. */
export interface GatewayEvent {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: {
    /** The host the client called — the custom domain, when one is mapped. */
    domainName: string;
    http: { method: string; sourceIp: string };
  };
}

export interface GatewayResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: boolean;
}

/**
 * Lambda refuses a response over 6 MB (6,291,556 bytes, counted on the
 * serialized result). Past that the caller would get an opaque gateway error,
 * so the adapter answers first, with room to spare for the envelope.
 */
export const MAX_RESULT_BYTES = 5_900_000;

export const RESPONSE_TOO_LARGE =
  "the response exceeds the hosted API's 6 MB limit — for a render, request a smaller width";

export function toRequest(event: GatewayEvent): Request {
  const { method } = event.requestContext.http;
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  const url = `https://${event.requestContext.domainName}${event.rawPath}${query}`;

  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {}))
    if (value !== undefined) headers.set(name, value);

  // The gateway base64-encodes any body it does not consider text.
  const carriesBody = event.body !== undefined && method !== "GET" && method !== "HEAD";
  const body = !carriesBody
    ? undefined
    : event.isBase64Encoded
      ? (fromBase64(event.body!) as unknown as BodyInit)
      : event.body;

  return new Request(url, { method, headers, body });
}

const jsonError = (statusCode: number, error: string): GatewayResult => ({
  statusCode,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
  },
  body: JSON.stringify({ error }, null, 2),
  isBase64Encoded: false,
});

/** Text goes through as text; base64 would cost a third of the 6 MB budget. */
const TEXT_TYPE = /^(text\/|application\/json|image\/svg\+xml)/;

export async function toResult(response: Response): Promise<GatewayResult> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });

  const type = response.headers.get("content-type") ?? "";
  // An event stream has no end to wait for, and this host cannot send a
  // response it has not finished. Refuse it rather than read it.
  if (type.startsWith("text/event-stream")) {
    await response.body?.cancel();
    return jsonError(501, "this host cannot serve a streamed response");
  }

  const isText = TEXT_TYPE.test(type);
  const result: GatewayResult = {
    statusCode: response.status,
    headers,
    body: isText ? await response.text() : toBase64(new Uint8Array(await response.arrayBuffer())),
    isBase64Encoded: !isText,
  };

  // The limit is on the serialized result, where a text body grows by its
  // JSON escapes — so measure that, but only when the body is big enough to
  // make it worth serializing twice.
  if (
    result.body.length > MAX_RESULT_BYTES / 4 &&
    new TextEncoder().encode(JSON.stringify(result)).byteLength > MAX_RESULT_BYTES
  )
    return jsonError(413, RESPONSE_TOO_LARGE);

  return result;
}
