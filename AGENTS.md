# Aspicio — agent guide

_Aspicio_ (Latin: "I look at") — a TypeScript-first 2D drawing viewer
(DXF and vector PDF) for the
web, with a headless pipeline that also serves AI agents: an HTTP API, an
MCP server, and installable skills/plugins. Live demo:
<https://aspicio.frontsail.app>.

## Tech stack

| What               | Choice                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------ |
| Language / runtime | TypeScript; bun (package manager + runtime backend)                                        |
| Toolchain          | Vite+ (`vp`) — dev, build, test (vitest), lint/format (oxlint/oxfmt), pack (tsdown)        |
| Rendering          | Three.js WebGL (viewer); resvg WASM/native for headless PNG                                |
| Parsing            | DXF: dxf-parser + custom entity handlers; PDF: own zero-dependency parser                  |
| E2E                | Playwright e2e suites: demo + every example app (react/elements/vue/svelte/vanilla/widget) |
| Hosting / deploy   | AWS (S3 + CloudFront for the demo, Lambda for the API), deployed from GitHub Actions       |
| Agent protocol     | MCP (official SDK; stdio + Streamable HTTP) + MCP Apps in-chat viewer                      |

## Architecture in 30 seconds

`parse → DrawingDocument → tessellate → { WebGL render | SVG | describe }`.
Everything up to WebGL is headless (browser/Node/Workers). Core is
framework-free; embed UI lives once in the Lit web components
(`packages/elements`), with `packages/react`, `packages/vue`, and
`packages/svelte` as thin veneers over them; the hosted API and the MCP
server expose the same pipeline to agents.
Details: [docs/architecture.md](docs/architecture.md).

## Layout

Everything under `packages/` publishes (INV-9) **except** where marked
private; `apps/` and `tools/` never publish. A private member of
`packages/` may point its `exports` at source, because no consumer
outside this repo resolves it.

```
packages/core     the library: parse → tessellate → render, camera, input
packages/elements <aspicio-embed> / <aspicio-preview> / <aspicio-layer-panel> (Lit)
packages/react    <AspicioEmbed> / <AspicioPreview> / <AspicioLayerPanel> — React veneer over elements
packages/vue      the same three components as a Vue 3 veneer over elements
packages/svelte   the same three components as Svelte 5 source (.svelte) over elements
packages/mcp      stdio MCP server (the six describe_*/render_* tools)
packages/agent-tools  the tool table both MCP surfaces implement (private)
apps/demo         standalone demo + main Playwright e2e suite
apps/api          hosted drawing API: /describe, /render, the PDF/doc pairs, /mcp
apps/widget       MCP Apps in-chat viewer widget, served by the api server
apps/react-example  real React embed integration + its e2e suite
apps/elements-example  plain-HTML embed integration + its e2e suite
apps/vue-example  real Vue embed integration + its e2e suite
apps/svelte-example  real Svelte embed integration + its e2e suite
apps/vanilla-example  hand-rolled UI on the raw core API + its e2e suite
apps/widget-example  MCP Apps widget showcase driven by a fake host + its e2e suite
skills/           Agent Skills shared by the Claude and Codex plugins
.claude-plugin/ .codex-plugin/ .mcp.json   plugin + marketplace manifests
docs/             architecture, guidelines, product specs, releasing
```

## Commands

- `vp run ready` — check + all unit tests + all builds (**the repo gate**)
- `vp run e2e` — Playwright against the demo (`E2E_PREVIEW=1` = prod build)
- `vp run dev` — demo dev server
- Releases: push a `v*.*.*` tag — see [docs/releasing.md](docs/releasing.md)

## Documentation index

| Doc                                                                        | Summary                                                    | Load when…                                                         |
| -------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------ |
| [docs/architecture.md](docs/architecture.md)                               | Pipeline, layers, assumptions, tech choices                | changing structure, adding a surface, or unsure where code belongs |
| [docs/guidelines.md](docs/guidelines.md)                                   | Gates, planning checklist, change protocol, regression CRA | planning any change; handling a regression                         |
| [docs/product-specs/README.md](docs/product-specs/README.md)               | Spec format + index of all feature specs                   | before changing product behavior                                   |
| [docs/product-specs/invariants.md](docs/product-specs/invariants.md)       | System-wide properties (`INV-*`)                           | always worth knowing; check before architectural moves             |
| [docs/product-specs/parsing.md](docs/product-specs/parsing.md)             | `PARSE-*` — DXF input → document                           | touching parse/ or entity support                                  |
| [docs/product-specs/parsing-pdf.md](docs/product-specs/parsing-pdf.md)     | `PDF-*` — PDF input → document, and what is skipped        | touching parse/pdf/ or any PDF claim                               |
| [docs/product-specs/viewer.md](docs/product-specs/viewer.md)               | `VIEW-*` — camera, layers, picking, measure, export        | touching core viewer behavior                                      |
| [docs/product-specs/demo.md](docs/product-specs/demo.md)                   | `DEMO-*` — demo app UX incl. deep links                    | touching apps/demo                                                 |
| [docs/product-specs/elements.md](docs/product-specs/elements.md)           | `ELEM-*` — web component behaviors                         | touching packages/elements                                         |
| [docs/product-specs/react.md](docs/product-specs/react.md)                 | `REACT-*` — component behaviors                            | touching packages/react or packages/elements                       |
| [docs/product-specs/vue.md](docs/product-specs/vue.md)                     | `VUE-*` — component behaviors                              | touching packages/vue or packages/elements                         |
| [docs/product-specs/svelte.md](docs/product-specs/svelte.md)               | `SVELTE-*` — component behaviors                           | touching packages/svelte or packages/elements                      |
| [docs/product-specs/agent-surface.md](docs/product-specs/agent-surface.md) | `AGT-*` — API, MCP, plugins                                | touching apps/api, packages/mcp, skills, manifests                 |
| [docs/releasing.md](docs/releasing.md)                                     | Tag-driven release runbook                                 | cutting or debugging a release                                     |
| [docs/registry-listings.md](docs/registry-listings.md)                     | MCP registry submission runbook                            | listing or updating the server in directories                      |
| [docs/README.md](docs/README.md)                                           | How docs/ itself is managed                                | adding or restructuring docs                                       |
| [CONTRIBUTING.md](CONTRIBUTING.md)                                         | Contributor mechanics: commands, testing, CI, releasing    | onboarding a human contributor                                     |

## Conventions & process (the short version)

- **Vite+ first**: use `vp` for anything it covers; bun only as the
  package-manager/runtime backend. Exception: publishing — `bun pm pack`
  then `npm publish` of the tarball (vp has no publish; bun resolves
  `catalog:` ranges; only npm speaks trusted publishing).
- Core stays framework-free and UI-opinion-free (INV-1); new entity types
  go through `registerEntityHandler` (INV-6).
- The renderer is e2e-tested; all other new logic ships with unit tests
  (INV-7); e2e fixtures cover both ByLayer and per-entity colors (INV-8).
- Workspace type resolution: checks/tests resolve `@aspicio/core` from
  source (tsconfig `paths` **and** the vite alias — new workspaces need
  both); pack/deploy steps use the built dist. Subpath aliases
  (`@aspicio/core/dxf`) must be listed **before** the bare
  `@aspicio/core` alias: a string alias matches prefixes and first match
  wins, so the bare one would otherwise rewrite the subpath to
  `…/core/src/index.ts/dxf`. A package's `sideEffects` globs must cover
  **both** layouts (`./dist/formats/*` and `./src/formats/*`): published
  consumers resolve through `dist`, in-repo apps through source aliases,
  and a dist-only glob silently drops side-effect modules in the latter.
- **Verifying a test by breaking the code: bypass the task cache.**
  `vp run <pkg>#build` can report a cache hit and replay its logs **without
  restoring `dist/`**, leaving the previous artifact on disk. So an e2e
  suite reruns against a stale bundle and passes, which reads as "the test
  proves nothing" when the truth is "the test never ran against your
  change". This has cost two people two debugging detours. Use
  `rm -rf dist && vp build`, and confirm the artifact — a size delta or a
  grep for a string only the changed code contains (removing the PDF
  parser from the widget takes `dist/widget.html` from 1,020,287 to
  990,341 bytes). Same family as `vp run e2e` cache-missing silently, but
  worse: this one looks like a passing verification.
- **`vp check` is not the gate; `vp run ready` is — and even the gate can
  cache-lie about the example apps.** The example apps compile
  `packages/core` **from source** under stricter settings than core's own
  tsconfig, so `noUnusedParameters` and `erasableSyntaxOnly` violations
  pass `vp check` and fail the build. Three incidents: Phase 0's
  constructor parameter properties, an unused parameter in the
  optional-content model, and the JPEG decoder's bit reader — where
  `vp run ready` **also passed locally** because the example-app build
  tasks cache-hit despite core source under them changing, and only CI
  (cold cache) caught it. If you touched core, fresh-build one example
  app (`cd apps/vanilla-example && rm -rf dist && vp build`) before
  believing a green gate.
- **A third-party runtime is not verified by a test of our model of it.**
  The demo's GA4 tag pushed its commands to `dataLayer` as plain arrays;
  gtag.js executes an entry only when it is an `arguments` object and reads
  an array as the legacy GTM `["object.method", …]` form, dropping it with
  no error. The tag loaded, the banner worked, unit tests asserted the array
  shape with `toEqual` (the bug, compared against itself), and the e2e suite
  deliberately never loaded the tag — six weeks of zero data behind a green
  gate. When code talks to someone else's runtime, one test must run the
  real thing and assert on the observable outcome (the request that leaves,
  the cookie that appears), not on the payload we constructed. The cost of
  reaching the real thing when it is awkward — here a production-only host
  gate, plus `.app` being HSTS-preloaded — is lower than the cost of not
  knowing: see `apps/demo/e2e/analytics-tag.spec.ts`. The same rule, a
  protocol this time: the move to Lambda was checked with hand-written
  `POST /mcp` requests and a config flag that promised JSON responses. A
  real MCP client also sends a `GET` for an event stream; the SDK answered
  it with a stream that never ends, the Lambda adapter waited for the end,
  and the process exited mid-request with no log line — on every session,
  from the first deploy. The protocol tests did run a real client, but
  wired straight to the handler, skipping the one layer that could not
  stream. The list of requests a server must survive comes from running
  its client through the deployed path: see
  `apps/api/tests/lambda-mcp.test.ts`.
- **Centralizing a contract: enumerate what it contains, not just its
  top-level fields.** Three bugs in one week shared this shape — shared
  machinery covered the obvious strings while something one level down
  stayed hand-maintained, and each looked correct until someone read the
  generated output. The shared MCP tool table left each server's
  `source` description hand-written, so `describe_pdf` told callers to
  send DXF. The OpenAPI generator rewrote each operation's own `summary`
  and `description` but not the strings nested in `parameters` and
  `responses`, so `/describe-pdf` documented "a .dxf file" and answered
  422 with "could not be parsed as DXF". The same generator left
  `operationId` appended rather than substituted, yielding
  `describeDxfPdf` — the most agent-visible name in the document. When
  you centralize, list every field the contract spans and assert the
  invariant over the _generated_ artifact, not the source literal.
- Specs lead. Cite spec IDs (`VIEW-3`, `INV-2`) in plans, tests, and PRs;
  surface conflicts instead of silently editing either side. Full rules:
  [docs/guidelines.md](docs/guidelines.md).
- On regressions: root-cause first (5-whys), report before fixing.

_`CLAUDE.md` is a symlink to this file — Claude Code and Codex read the
same guide._

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->
