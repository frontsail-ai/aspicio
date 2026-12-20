# @aspicio/api

A serverless HTTP API (deployed on AWS Lambda) exposing Aspicio's headless
drawing pipeline — structured facts and rendered images for agents,
scripts, and integrations. Reads DXF and the vector content of PDF. No
browser, no WebGL: parsing and SVG generation are pure JS, and PNG
rasterizes the SVG with native resvg inside the function.

## Endpoints

| Endpoint                         | Returns                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET \| POST /describe`          | JSON summary of a **DXF**: units, bounds/size, entity + segment counts, layers with the color actually drawn, per-type entity counts, skipped types                                   |
| `GET \| POST /render`            | A **DXF** as an image — `?format=png` (default) or `svg`                                                                                                                              |
| `…/describe-pdf`, `…/render-pdf` | The same two for **PDF** only                                                                                                                                                         |
| `…/describe-doc`, `…/render-doc` | The same two for **either format**, detected from the bytes                                                                                                                           |
| `GET /openapi.json`              | OpenAPI 3.1 description of this API — import it into ChatGPT Actions, Gemini/Grok function calling, or any OpenAPI-speaking tool                                                      |
| `POST /mcp`                      | Remote MCP (Streamable HTTP, stateless): the six `describe_*`/`render_*` tools plus `view_dxf` (interactive in-chat viewer) for web clients with connector support — no local install |
| `GET /health`                    | `{ "status": "ok" }`                                                                                                                                                                  |

Input is either a fetched URL (`?src=<url>`) or the file itself as the POST
body — ASCII and binary DXF alike, and PDF, all auto-detected from the
bytes. A typed endpoint handed the wrong format answers 422 naming the
endpoint that would have worked.

A PDF render shows vector line work and text, not a page facsimile:
images, shadings, and transparency are reported as skipped rather than
drawn. PDF measurements are in points, because a PDF carries no drawing
scale.

`/render` options: `width` (PNG width in px, 1–4000, default 1200) and `bg`
(background as `%23rrggbb` hex, or `none` for transparent; defaults to the
demo's dark slate).

```bash
curl "https://aspicio-api.frontsail.app/describe?src=https://example.com/plan.dxf"
curl -X POST --data-binary @plan.dxf "https://aspicio-api.frontsail.app/render?format=png&width=1600" -o plan.png
```

## Guards

- `src` must be http(s); loopback, private-range IPv4, and IPv6
  local/unique-local addresses are refused — **on every redirect hop**
  (redirects are followed manually, max 5)
- A host is local by what its name **resolves to**, not only by how it is
  written: every resolved address is checked, and the connection goes to
  an address that was checked (`src/pinned-fetch.ts`), so a public name
  that points at `127.0.0.1` is refused like `127.0.0.1` itself
- 8 MB cap on a fetched `src` (checked against `content-length` before
  buffering, and again after), 10 s fetch timeout
- 4 MB cap on a drawing sent as the request body: the hosting platform
  cannot deliver a larger request. The 413 says to send it as `src` instead
- A response over the platform's 6 MB limit — in practice a very wide PNG
  of a dense drawing — is a 413 that suggests a smaller `width`
- `bg` is whitelisted to hex colors so query input can't break out of the
  SVG attribute it lands in
- `GET /mcp` is a 405: the server is stateless and offers no event
  stream, which is what that request asks for
- The drawing endpoints and `/mcp` are rate-limited per client IP
  (60/min, counted per function instance); `/health` and `/` stay exempt.
  The gateway in front also throttles the API as a whole and answers 429
  itself, with its own body. A firewall at the CDN edge blocks an address
  that floods the API, with a 403 page of its own
- Errors are JSON with meaningful statuses: 400 (bad input), 413 (too
  large), 422 (unparseable drawing), 429 (rate-limited), 502 (upstream fetch
  failed)

## Development

```bash
cd apps/api
bunx vp run dev          # local server on :8788 (native resvg; build the
                         # widget first for the view_dxf viewer resource)
bunx vp test             # unit tests (rasterizer injected — the full
                         # contract suite runs the real handler in-memory)
bunx vp run build:lambda # package the deployable bundle into lambda-dist/
```

The request logic lives in `src/handler.ts`, pure except for an injected
`RenderPng` and rate check. `src/lambda.ts` is the deployed entry: it wires
the native resvg rasterizer, the built widget and the per-client limiter
(`src/rate-limit.ts`), and `src/lambda-adapter.ts` translates API Gateway's
events to and from the web `Request`/`Response` the handler speaks.
`src/edge.ts` tells a request the CDN edge forwarded from one that reached
the gateway directly, and takes the caller's address from the edge. CI
deploys the prebuilt bundle to the Lambda function on every master push
(`.github/workflows/deploy.yml`); production answers at
https://aspicio-api.frontsail.app. The function, its gateway, the CDN edge and
their limits are Terraform in the private `frontsail-apps` repo.

To run the packaged function locally the way Lambda runs it:

```bash
bunx vp run -F @aspicio/core -F @aspicio/widget build && bunx vp run build:lambda
(cd lambda-dist && bun install --os=linux --cpu=arm64)
docker run --rm -p 9000:8080 -v "$PWD/lambda-dist:/var/task:ro" \
  public.ecr.aws/lambda/nodejs:24 index.handler
# then POST an API Gateway (payload 2.0) event to
# http://localhost:9000/2015-03-31/functions/function/invocations
```
