# Architecture

## The pipeline in 30 seconds

```
drawing bytes ──parse──▶ DrawingDocument ──tessellate──▶ Tessellation ──┬─▶ WebGL renderer (viewer)
   (registered parsers)  (normalized model)  (batched geometry)         ├─▶ SVG string (export / API / MCP)
                                                                        └─▶ DrawingSummary (describe)
```

Parse is the only format-aware step, and each format's parser is injected
rather than imported (INV-11) — everything below it is format-blind.

Every consumer — browser viewer, demo, React embed, HTTP API, MCP server —
sits on the same parse → tessellate core. The pipeline through SVG and
describe is **headless** (no DOM/WebGL): it runs in browsers, Node, and
serverless runtimes alike. Only the WebGL renderer needs a browser.

## Layers

| Layer           | Lives in                                                                                   | Why it exists                                                                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parse           | `packages/core/src/parse/`                                                                 | Turn messy drawing input into one normalized document (layers, entities, blocks, layouts, units); count what it can't handle (INV-3). One parser per format, each behind its own entry point (INV-11) |
| Tessellate      | `packages/core/src/tessellate/`                                                            | Flatten entities into batched line/fill geometry, one accumulator per layer — one draw call per layer keeps huge drawings interactive. Extensible via the entity-handler registry (INV-6)             |
| Render          | `packages/core/src/render/`                                                                | Three.js/WebGL presentation of tessellation; render-on-demand only (INV-4)                                                                                                                            |
| Viewer facade   | `packages/core/src/viewer.ts`                                                              | The one public object: load, camera, layers, picking, snap, export, events                                                                                                                            |
| Input           | `packages/core/src/input/`                                                                 | Attachable, framework-free gesture + keyboard routers                                                                                                                                                 |
| Bindings & apps | `packages/elements/`, `packages/react/`, `packages/vue/`, `packages/svelte/`, `apps/demo/` | UI opinion lives here, never in core (INV-1). The Lit web components are the one implementation of embed UI; the React, Vue, and Svelte packages are thin veneers over them                           |
| Agent surface   | `apps/api/` (hosted API), `packages/mcp/` (stdio), `apps/widget/`                          | The same headless pipeline exposed over HTTP and MCP; shared guard semantics (INV-5). The widget is the viewer repackaged as an MCP Apps resource the api server serves in-chat (AGT-14)              |
| Packaging       | `skills/`, `.claude-plugin/`, `.codex-plugin/`, `.mcp.json`                                | One skills source consumed by both Claude Code and Codex plugin wrappers                                                                                                                              |

## Key technical assumptions

- **Offset space.** Geometry is re-centered around the drawing's midpoint
  for float precision; camera poses (`view`/`setView`) are in offset
  space, so snapshots are only meaningful per document (VIEW-3).
- **Color truth is the tessellation.** Per-layer segment-weighted color
  counts computed during tessellation feed every color display (INV-2).
- **Resolution order.** Dashes: entity → layer → continuous. Weights:
  entity → block override → layer → hairline. Block entities on layer "0"
  adopt the insert's layer.
- **Snap index is lazy** and typed-array-backed; built per loaded space on
  first use.
- **PNG without a GPU** is SVG rasterized by native resvg (hosted API
  and stdio MCP alike). Text renders as stroke paths, so rasterization
  needs no fonts.
- **Workspace resolution:** checks/tests resolve `@aspicio/core` from
  source (tsconfig `paths` + vite alias — both halves required, or CI
  breaks when `dist` is absent); deploy bundles and packs resolve the
  built dist, so deploys build core first.

## Tech choices

| Choice                       | Reason                                                                                                                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vite+ (`vp`) on bun          | One CLI for dev/build/test/lint/format; bun only as package manager/runtime backend                                                                                                                                  |
| Three.js                     | Batched WebGL lines/fills without hand-rolled GL; tree-shakes acceptably for headless use (ear-clipping only)                                                                                                        |
| dxf-parser + custom handlers | Battle-tested group-code parsing; HATCH/VIEWPORT and other gaps filled via our registry                                                                                                                              |
| Own PDF parser (no deps)     | A PDF reader is object/xref plumbing, not a format library: inflate is the platform's `DecompressionStream` and predictors are ~40 lines, so a dependency would cost more than it saves                              |
| Lit (web components)         | One shadow-DOM implementation of the embed UI serves every framework; static styles ship as constructed stylesheets (CSSOM), so strict host CSPs can't strip them                                                    |
| AWS (CloudFront, Lambda)     | Demo: static files behind a CDN. API: one Lambda behind an API Gateway, with a CDN edge and its firewall in front. Terraform lives in frontsail-apps; CI deploys through an OIDC role and smoke-tests the live hosts |
| resvg                        | Fast native (Node) rasterizer; a WASM build exists for edge runtimes if one returns to the stack                                                                                                                     |
| MCP (stdio, official SDK)    | Vendor-neutral agent protocol — one server serves Claude, Codex, Cursor; contract-tested against the wire protocol                                                                                                   |
| MCP Apps (`ext-apps` SDK)    | The real viewer shipped as one self-contained in-chat widget from the api server — a single implementation for ChatGPT, Claude, and any spec host                                                                    |

## Intentionally simple (for now)

- No editing, no 3D.
- UTF-8 only; pre-2007 ANSI code pages decode lossily.
- The API's abuse perimeter is SSRF guards, size caps, per-IP rate
  limits, and a firewall at the CDN edge that blocks an address that
  floods — no auth. The public host answers on IPv4 only, because per-IP
  is weak against IPv6 /64 rotation; keying on the /64 prefix is the step
  to take before turning IPv6 on.
- Deep links cover the demo's bundled sample only (DEMO-7).

## Migration paths

- The URL-fetch guard is duplicated between API and MCP; consolidation
  into a shared core helper is the named follow-up (INV-5 stays the spec).
- The widget hand-rolls a shadow-root wrapper around the core viewer;
  consuming `<aspicio-embed>` from `@aspicio/elements` instead is the
  named consolidation follow-up (AGT-14 stays the spec).
- A third surface slots into the deploy matrix and the plugin
  manifests without structural change.
