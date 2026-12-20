import { describeDrawing, parseWith, tessellateSpace, tessellationToSvg } from "@aspicio/core";
import type { DrawingParser } from "@aspicio/core";
import type { ToolFormat } from "@aspicio/agent-tools";
import {
  DRAWING_SUMMARY_SHAPE as SHARED_SUMMARY_SHAPE,
  INLINE_PDF_REFUSAL,
  READ_ONLY_HINTS,
  sourceDescription,
  spaceSchema,
  TOOLS,
  widthSchema,
} from "@aspicio/agent-tools";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  INLINE_EMBED_BYTES,
  LOAD_TOOL_NAME,
  VIEWER_META_KEY,
  VIEWER_RESOURCE_URI,
} from "@aspicio/widget/meta";
import type { ViewerMeta } from "@aspicio/widget/meta";
import { z } from "zod";
import registry from "../../../server.json";
import { toBase64 } from "./base64.ts";
import { ENDPOINTS, otherFormat, PARSERS } from "./endpoints.ts";
import type { Kind } from "./endpoints.ts";
import { fetchDrawing } from "./fetch.ts";
import type { FetchUrl } from "./fetch.ts";
import type { RenderPng } from "./handler.ts";

const DEFAULT_BG = "#16181d";

// This surface has no filesystem, so it declares the pathless source forms.
const SOURCE_DESC = sourceDescription({ paths: false });

/**
 * Resolve a remote-MCP `source`: a guarded URL fetch, or inline text (AGT-7).
 *
 * An inline PDF is refused rather than encoded. `TextEncoder` would mangle the
 * binary and the failure would surface from deep in the object layer, telling
 * the caller nothing about what they actually got wrong.
 */
async function loadDrawing(source: string, fetchUrl?: FetchUrl): Promise<Uint8Array> {
  const s = source.trim();
  if (/^https?:\/\//i.test(s)) return fetchDrawing(s, undefined, fetchUrl);
  if (s.startsWith("%PDF-")) throw new Error(INLINE_PDF_REFUSAL);
  return new TextEncoder().encode(source);
}

// Mirrors DrawingSummary (packages/core describe.ts). Declared as the output
// schema of describe_dxf and view_dxf so models consume results reliably;
// the contract tests round-trip real summaries through a validating client,
// so drift from core fails CI.
const DRAWING_SUMMARY_SHAPE = SHARED_SUMMARY_SHAPE;

/** A stateless HTTP link to the same render, for URL sources — chat UIs
 * that drop MCP image blocks from user display can still show a plain
 * image URL (AGT-9). Returns undefined for inline sources (nothing to link).
 *
 * `format` is required, and picks the endpoint that reads it. This was written
 * when `render_dxf` was the only render tool and always linked `/render`;
 * once `render_pdf` and `render_doc` shared the call, every PDF link answered
 * 422. */
export function renderLink(
  origin: string,
  source: string,
  width: number,
  format: ToolFormat,
  space?: string,
): string | undefined {
  const s = source.trim();
  if (!/^https?:\/\//i.test(s)) return undefined;
  const query = space === undefined ? "" : `&space=${encodeURIComponent(space)}`;
  return `${origin}${ENDPOINTS.render[format]}?src=${encodeURIComponent(s)}&width=${width}${query}`;
}

/** Build the same describe/render tools as the local server, for the hosted API,
 * plus the MCP Apps viewer (AGT-14). `widgetHtml` is the built widget bundle;
 * tests inject a stub so they never depend on the widget build. */
async function parseFor(
  parsers: readonly DrawingParser[],
  bytes: Uint8Array,
  kind: Kind,
): Promise<Awaited<ReturnType<typeof parseWith>>> {
  try {
    return await parseWith(parsers, bytes);
  } catch (error) {
    const other = otherFormat(parsers, bytes);
    // Name a tool that exists, looked up rather than spelled from a pattern.
    const tool = other && TOOLS.find((t) => t.kind === kind && t.format === other);
    if (other && tool) throw new Error(`This is a ${other.toUpperCase()}. Use ${tool.name}.`);
    throw error;
  }
}

function createServer(
  renderPng: RenderPng,
  widgetHtml?: string,
  origin = "",
  fetchUrl?: FetchUrl,
): McpServer {
  const server = new McpServer(
    // The hosted API deploys from master, not from release tags; the honest
    // version is the registry-pinned one in server.json (bumped pre-tag),
    // which the drift guards already keep coherent. Title and icon ride
    // along so hosts can label the connector properly.
    {
      name: "aspicio",
      title: registry.title,
      version: registry.version,
      icons: registry.icons,
      websiteUrl: registry.websiteUrl,
    },
    {
      instructions:
        "When the user asks to see, show, or explore a drawing, prefer the interactive viewer " +
        "(view_dxf) over a static render — panning, zooming, and layer toggles are far more " +
        "useful to them than a fixed image. If your platform requires the user to approve " +
        "interactive tools first, offer the viewer and ask instead of silently falling back " +
        "to a static render. The viewer reads DXF and vector PDF alike. Use the describe_* " +
        "and render_* tools for your own analysis.",
    },
  );

  /**
   * The shared description plus this surface's own guidance.
   *
   * The tool set and its core meaning come from the shared table so the two
   * MCP surfaces cannot drift (AGT-16). What is genuinely local stays local:
   * only the hosted server has an interactive viewer to point at, and only it
   * can hand back a direct image link.
   */
  const hostedDescription = (tool: (typeof TOOLS)[number]): string => {
    const extra: string[] = [];
    if (tool.kind === "render")
      extra.push(
        "Some chat UIs do not display the returned image to the user: for URL sources the result also includes a direct image link — show it (e.g. as a markdown image) when they need to see the render.",
      );
    // The viewer opens both formats now (AGT-14), so every tool recommends it.
    extra.push(
      "When the user wants to see or explore the drawing themselves, prefer view_dxf (interactive viewer) — if your platform gates it behind user approval, offer it and ask rather than substituting a static render.",
    );
    return [tool.description, ...extra].join(" ");
  };

  for (const tool of TOOLS) {
    const parsers = PARSERS[tool.format];
    if (tool.kind === "describe") {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          annotations: READ_ONLY_HINTS,
          description: hostedDescription(tool),
          inputSchema: { source: z.string().describe(SOURCE_DESC), space: spaceSchema },
          outputSchema: DRAWING_SUMMARY_SHAPE,
        },
        async ({ source, space }) => {
          const doc = await parseFor(parsers, await loadDrawing(source, fetchUrl), "describe");
          const summary = describeDrawing(doc, { space });
          return {
            content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
            structuredContent: summary as unknown as Record<string, unknown>,
          };
        },
      );
    } else {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          annotations: READ_ONLY_HINTS,
          description: hostedDescription(tool),
          inputSchema: {
            source: z.string().describe(SOURCE_DESC),
            width: widthSchema,
            space: spaceSchema,
          },
        },
        async ({ source, width, space }) => {
          const doc = await parseFor(parsers, await loadDrawing(source, fetchUrl), "render");
          const svg = tessellationToSvg(tessellateSpace(doc, space), undefined, {
            background: DEFAULT_BG,
            // Paper under a bounded page, matching the canvas (VIEW-12, VIEW-17).
            // No-ops for a space with no page box, so DXF output is unchanged.
            sheet: "#ffffff",
          });
          const png = await renderPng(svg, width ?? 1200);
          const link = renderLink(origin, source, width ?? 1200, tool.format, space);
          return {
            content: [
              { type: "image", data: toBase64(png), mimeType: "image/png" },
              ...(link
                ? [{ type: "text" as const, text: `Direct image link (for the user): ${link}` }]
                : []),
            ],
          };
        },
      );
    }
  }

  // The in-chat interactive viewer (MCP Apps, AGT-14). Hosts without the
  // extension ignore the UI metadata and still get a usable text result.
  registerAppResource(
    server,
    "Aspicio DXF viewer",
    VIEWER_RESOURCE_URI,
    {
      // No `_meta.ui.csp`: the widget parses the drawing in-iframe and makes
      // no network requests, so the spec's restrictive default CSP is exact.
    },
    async () => ({
      contents: [
        {
          uri: VIEWER_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: widgetHtml ?? "<!doctype html><!-- widget bundle not provided -->",
        },
      ],
    }),
  );

  registerAppTool(
    server,
    "view_dxf",
    {
      title: "Open a drawing in the interactive viewer",
      annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false },
      description:
        "Open an interactive viewer the user can pan, zoom, and toggle layers in (renders in-chat on MCP Apps-capable hosts). Reads DXF and vector PDF; for a PDF it shows line work and text rather than a page facsimile, so images, shadings, and transparency are absent by design. Use this when the user wants to see or explore the drawing themselves; for your own analysis use a describe_* tool (facts) or a render_* tool (image). The viewer shows only the drawing from this call. Delivery is handled by the widget itself: small drawings are embedded in the result and larger URL-sourced drawings are fetched by the widget through its own tool call — never re-fetch or inline the file for the viewer's sake, and don't blind-retry if the user reports an empty viewer (the viewer posts its actual status back to the conversation context).",
      inputSchema: {
        source: z.string().describe(SOURCE_DESC),
        allow_file_open: z
          .boolean()
          .optional()
          .describe(
            "Show open-file controls in the viewer (default false: viewer is locked to this drawing)",
          ),
      },
      outputSchema: DRAWING_SUMMARY_SHAPE,
      _meta: { ui: { resourceUri: VIEWER_RESOURCE_URI } },
    },
    async ({ source, allow_file_open }: { source: string; allow_file_open?: boolean }) => {
      const bytes = await loadDrawing(source, fetchUrl);
      const doc = await parseWith(PARSERS.doc, bytes);
      const summary = describeDrawing(doc);
      const allowFilePicker = allow_file_open === true;
      const trimmed = source.trim();
      const isUrl = /^https?:\/\//i.test(trimmed);
      // The drawing travels widget-only (invisible to the model): embedded in
      // `_meta` when small, pulled by the widget via LOAD_TOOL_NAME when the
      // source is a URL — hosts cap inline results (claude.ai ~150K chars),
      // so big payloads are not deliverable through the result itself.
      const viewerMeta: ViewerMeta =
        bytes.byteLength <= INLINE_EMBED_BYTES
          ? { bytesBase64: toBase64(bytes), byteLength: bytes.byteLength, allowFilePicker }
          : isUrl
            ? { source: trimmed, byteLength: bytes.byteLength, allowFilePicker }
            : { tooLarge: true, byteLength: bytes.byteLength, allowFilePicker };
      const text =
        viewerMeta.bytesBase64 !== undefined
          ? "Opened the drawing in the interactive viewer."
          : viewerMeta.source !== undefined
            ? "Viewer opened; it is fetching the drawing itself and will report its status."
            : "The drawing was passed inline and exceeds the viewer's embed limit; returned the structured summary instead. Host it at an http(s) URL to view it interactively.";
      return {
        content: [{ type: "text", text }],
        structuredContent: summary as unknown as Record<string, unknown>,
        _meta: { [VIEWER_META_KEY]: viewerMeta },
      };
    },
  );

  // The widget's data channel (AGT-14): app-only visibility keeps it out of
  // the model's tool list; the widget calls it over the bridge to pull the
  // drawing, whole or in byte ranges when a host caps single responses.
  registerAppTool(
    server,
    LOAD_TOOL_NAME,
    {
      title: "Load a DXF for the viewer widget",
      annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false },
      description:
        "Internal: returns DXF bytes (base64) for the in-chat viewer. Called by the widget, not the model.",
      inputSchema: {
        source: z.string().describe("http(s) URL of the drawing (same guards as the other tools)"),
        offset: z.number().int().min(0).optional().describe("Byte offset of the requested range"),
        length: z
          .number()
          .int()
          .min(1)
          .max(4_000_000)
          .optional()
          .describe("Byte length of the requested range"),
      },
      outputSchema: {
        bytesBase64: z.string().describe("The requested bytes, base64"),
        byteLength: z.number().int().describe("Total size of the whole file"),
        offset: z.number().int().describe("Byte offset this slice starts at"),
      },
      _meta: { ui: { resourceUri: VIEWER_RESOURCE_URI, visibility: ["app"] } },
    },
    async ({ source, offset, length }: { source: string; offset?: number; length?: number }) => {
      const bytes = await loadDrawing(source, fetchUrl);
      const start = offset ?? 0;
      const slice =
        offset === undefined && length === undefined
          ? bytes
          : bytes.subarray(start, length === undefined ? undefined : start + length);
      return {
        content: [{ type: "text", text: `${slice.byteLength} bytes at offset ${start}` }],
        structuredContent: {
          bytesBase64: toBase64(slice),
          byteLength: bytes.byteLength,
          offset: start,
        },
      };
    },
  );

  return server;
}

/**
 * Handle one Streamable-HTTP MCP request, statelessly: each request gets a
 * fresh server + transport pair (no session affinity — correct for a Lambda
 * function, where any instance may serve any request). JSON responses are enabled so
 * plain request/response clients need no SSE.
 */
export async function handleMcp(
  req: Request,
  renderPng: RenderPng,
  widgetHtml?: string,
  fetchUrl?: FetchUrl,
): Promise<Response> {
  // GET asks for the protocol's optional server-to-client event stream. This
  // server is stateless — each request gets a fresh server — so it never has
  // a message to push, and the stream the SDK would open here stays open
  // forever, carrying nothing but keep-alives. On a host that must finish a
  // response before sending it (Lambda) that is a request which never
  // completes. 405 is the protocol's own answer for "no stream offered at
  // this endpoint" — the SDK's stateless example gives the same — and
  // clients take it silently.
  if (req.method === "GET")
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed: this server offers no event stream" },
        id: null,
      }),
      {
        status: 405,
        headers: {
          allow: "POST, DELETE",
          "content-type": "application/json",
          "access-control-allow-origin": "*",
        },
      },
    );

  const server = createServer(renderPng, widgetHtml, new URL(req.url).origin, fetchUrl);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(req);
}
