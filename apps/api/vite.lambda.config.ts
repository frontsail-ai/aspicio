import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

// Packages the API for AWS Lambda (`vp build --config vite.lambda.config.ts`):
// one self-contained ESM bundle, `lambda-dist/index.mjs`, whose `handler`
// export is the function's entry point. Native resvg stays external — its
// platform binary cannot be bundled — so the deploy installs it next to the
// bundle from lambda-dist/package.json, for the function's platform:
//   cd lambda-dist && bun install --os=linux --cpu=arm64
// Unlike vite.config.ts, @aspicio/core resolves through node_modules to its
// built dist (deploys use dist, not source — build core and the widget first).
const out = (path: string) => fileURLToPath(new URL(`lambda-dist/${path}`, import.meta.url));

export default defineConfig({
  build: {
    ssr: fileURLToPath(new URL("src/lambda.ts", import.meta.url)),
    target: "node24",
    outDir: "lambda-dist",
    emptyOutDir: true,
    rollupOptions: {
      output: { entryFileNames: "index.mjs" },
      external: ["@resvg/resvg-js"],
    },
  },
  ssr: { noExternal: true, external: ["@resvg/resvg-js"] },
  plugins: [
    {
      name: "lambda-package-file",
      closeBundle() {
        mkdirSync(out(""), { recursive: true });
        writeFileSync(
          out("package.json"),
          `${JSON.stringify(
            {
              name: "aspicio-api-lambda",
              private: true,
              type: "module",
              dependencies: { "@resvg/resvg-js": "^2.6.2" },
            },
            null,
            2,
          )}\n`,
        );
      },
    },
  ],
});
