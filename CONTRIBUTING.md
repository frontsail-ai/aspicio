# Contributing to Aspicio

The full project guide — architecture, layout, conventions, and the
documentation index — lives in [AGENTS.md](AGENTS.md) (humans and coding
agents read the same file). This page covers the day-to-day mechanics.

## Setup and commands

Toolchain: [Vite+](https://viteplus.dev) (`vp`) on top of bun.

```bash
vp install       # install dependencies
vp run dev       # start the demo app
vp check         # format, lint, type-check
vp run -r test   # run all unit tests
vp run e2e       # run browser e2e tests (Playwright)
vp run ready     # check + test + build everything (the repo gate)
```

With [just](https://just.systems) and [mprocs](https://github.com/pvolok/mprocs)
installed (`brew install just mprocs`), the multi-process shortcuts:

```bash
just run       # demo app + API side by side (mprocs.yaml)
just run-all   # every app + API, pinned ports (mprocs-all.yaml)
just check     # the repo gate (vp run ready)
```

## Testing

- **Bundle gate** (`tools/bundle-gate/`, Vitest driving real Vite
  builds): proves a single-format consumer bundles no other format's
  code (INV-11). It runs in the `build` phase, because it resolves the
  packages through their published `exports`/`sideEffects` maps rather
  than source aliases.
- **Wiring gate** (`tools/wiring-gate/`, Vitest reading source and
  manifests): proves every cross-workspace `@aspicio/*` import names a
  subpath the target package actually exports, so a tsconfig path or
  vite alias cannot be the only reason an import resolves. It also pins
  the shared agent-tool table to zod alone. Cheap and alias-free — it
  reads files rather than building.
- **Unit tests** (`packages/core/tests/`, plus the binding packages
  `packages/{elements,react,vue,svelte}/tests/`, Vitest): parsing,
  geometry math, tessellation, camera invariants, gestures (happy-dom),
  the viewer facade (mocked renderer), and each binding's component
  lifecycle (mocked core).
- **Agent-surface tests** (`apps/api/tests/`, `packages/mcp/tests/`,
  `apps/widget/tests/`, Vitest): the hosted API's routing, fetch guards,
  rate limiting, and remote MCP contract (in-memory Streamable HTTP
  round-trips — including the MCP Apps viewer resource and `view_dxf`
  payload); the stdio MCP tools; the widget's state logic; and the
  manifest/README drift guards.
- **E2E tests** (seven Playwright suites — `apps/demo/e2e/` plus
  `apps/{elements,react,vue,svelte,vanilla,widget}-example/e2e/`):
  real-browser coverage of the WebGL renderer, the demo app —
  pixel-level render checks, layer toggling, zoom/pan/rotate/fit,
  synthetic multi-touch pinch and twist, file loading, error handling,
  the mobile layout — and each framework's embed integration.

The renderer is intentionally untested at the unit level (it needs a real
WebGL context); the e2e suite exercises it end to end instead. All other
new logic ships with unit tests (INV-7).

## CI and deploys

CI runs the same gates on every PR, plus a smoke suite against the
production build ([ci.yml](.github/workflows/ci.yml)). Pushes to `master`
deploy the demo and the drawing API to AWS (the canonical
aspicio.frontsail.app / aspicio-api.frontsail.app hosts, smoke-tested
post-deploy) ([deploy.yml](.github/workflows/deploy.yml)). There are no
preview deploys: a PR is verified by CI alone. The hosting itself —
buckets, CDN, the API's function, gateway and edge, response headers — is
Terraform in the private `frontsail-apps` repo, so a change to the demo's
response headers or to the API's limits is made there.

## Adding entity support

New DXF entity types go through the handler registry
(`registerEntityHandler`, INV-6) — no changes to the pipeline itself.
Check [docs/product-specs/parsing.md](docs/product-specs/parsing.md)
first; specs lead, and e2e fixtures must cover both ByLayer and
per-entity colors (INV-8).

## Releasing

```bash
git tag v0.5.0 && git push origin v0.5.0
```

CI gates, versions, builds, and publishes the six public packages
(`@aspicio/core`, `@aspicio/elements`, `@aspicio/react`, `@aspicio/vue`,
`@aspicio/svelte`, `@aspicio/mcp`). Full runbook —
one-time npm setup, versioning policy, dry runs, recovery — in
[docs/releasing.md](docs/releasing.md).
