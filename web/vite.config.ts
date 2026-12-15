import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import { visualizer } from "rollup-plugin-visualizer";
import { zyzz } from "zyzz/vite";
import { resolve } from "node:path";

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

const devAllowedHosts = readDevAllowedHosts();
const executeSpec = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
).dependencies["@disjukr/execute"];
// A file dependency can contain changes absent from the published tag.
// Keep the checked-in release notice intact and never expose a local path.
const localExecuteNotice = executeSpec.startsWith("file:")
  ? `Execute runtime in Rieul

@disjukr/execute (local workspace)
The source and build scripts are in the local dependency specified by
@disjukr/execute in web/package.json. This build is for local preview.

Runtime notices and license texts are served under /execute-runtime/licenses/.
`
  : undefined;

export default defineConfig({
  plugins: [
    {
      name: "execute-runtime-assets",
      apply: (_config, env) => !env.isPreview,
      configureServer(server) {
        if (!localExecuteNotice) return;
        server.middlewares.use("/execute-source.txt", (_req, res) => {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end(localExecuteNotice);
        });
      },
      generateBundle() {
        if (localExecuteNotice)
          this.emitFile({
            type: "asset",
            fileName: "execute-source.txt",
            source: localExecuteNotice,
          });
      },
      configResolved(config) {
        execFileSync(process.execPath, [
          fileURLToPath(
            new URL(
              "./node_modules/@disjukr/execute/bin/copy-assets.js",
              import.meta.url,
            ),
          ),
          resolve(config.publicDir, "execute-runtime"),
        ]);
      },
    },
    // Protocol modules also execute in workers: CSS injection requires document.
    zyzz({ exclude: ["src/protocol/**"] }),
    solid(),
    {
      name: "verify-native-solid-runtime",
      generateBundle() {
        const legacyModules = [...this.getModuleIds()].filter((id) =>
          /[/\\]node_modules[/\\](?:\.pnpm[/\\][^/\\]+[/\\]node_modules[/\\])?(?:react|react-dom|jotai|unsaturated)(?:[/\\]|$)/.test(
            id,
          ),
        );
        if (legacyModules.length)
          this.error(
            `Legacy state or React runtime remains in the Solid build:\n${legacyModules.join("\n")}`,
          );
      },
    },
    visualizer({
      filename: "dist/bundle-stats.html",
      gzipSize: true,
      brotliSize: true,
      template: "flamegraph",
    }),
  ],
  // Discover fixture dependencies before serving parallel browser tests. Late
  // discovery otherwise reloads live pages and invalidates lifetime assertions.
  optimizeDeps: {
    // A local file: build can change without changing the lockfile. Serve the
    // ESM entry directly so its exports stay in sync with the copied runtime.
    exclude: ["@disjukr/execute"],
    entries: ["index.html", "tests/fixtures/*.html"],
    // Workers load through new URL(), outside the HTML import scanner. Discover
    // their dependencies up front so opening an editor cannot reload other tabs.
    include: [
      "monaco-editor/esm/vs/editor/editor.worker.js",
      "monaco-editor/esm/vs/language/css/css.worker.js",
      "monaco-editor/esm/vs/language/html/html.worker.js",
      "monaco-editor/esm/vs/language/json/json.worker.js",
      "monaco-editor/esm/vs/language/typescript/ts.worker.js",
    ],
  },
  server: {
    headers: isolationHeaders,
    allowedHosts: devAllowedHosts,
    port: 5173,
  },
  preview: { headers: isolationHeaders },
  build: {
    rolldownOptions: {
      input: {
        app: resolve(import.meta.dirname, "index.html"),
      },
    },
  },
});

function readDevAllowedHosts(): string[] {
  const configUrl = new URL("../tmp/dev/rieul.yaml", import.meta.url);
  let yaml: string;
  try {
    yaml = readFileSync(configUrl, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const domain = yaml
    .match(/^\s*domain:\s*["']?([^"'\s#]+)["']?/m)?.[1]
    ?.trim()
    .toLowerCase();
  return domain ? [domain] : [];
}
