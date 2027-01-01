import { existsSync } from "node:fs";
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const coreDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(coreDir, "dist");
const nodeModulesDir = path.join(coreDir, "node_modules");

const ESM_CJS_SHIM_BANNER = [
  'import { createRequire as __asdCreateRequire } from "node:module";',
  'import { fileURLToPath as __asdFileURLToPath } from "node:url";',
  'import { dirname as __asdDirname } from "node:path";',
  "const require = __asdCreateRequire(import.meta.url);",
  "const __filename = __asdFileURLToPath(import.meta.url);",
  "const __dirname = __asdDirname(__filename);",
].join("\n");

// Preserve dynamic imports across the independent entry builds.
const tlsChunks = {
  name: "tls-chunks",
  setup({ onResolve }) {
    onResolve({ filter: /\/(tls|acme)\.ts$/ }, ({ kind, path: importPath, resolveDir }) => {
      if (kind !== "dynamic-import") return;
      const source = path.resolve(resolveDir, importPath);
      if (source === path.join(coreDir, "src", "server", "tls.ts")) {
        return { path: "./tls-chunk.mjs", external: true };
      }
      if (source === path.join(coreDir, "src", "server", "acme.ts")) {
        return { path: "./acme-chunk.mjs", external: true };
      }
    });
  },
};

const commonBuildOptions = {
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: false,
  minify: false,
  treeShaking: true,
  plugins: [tlsChunks],
  logLevel: "info",
  alias: {
    // Ensure a single copy of zod across core/ and packages/protocol/.
    zod: path.join(nodeModulesDir, "zod"),
  },
  banner: {
    js: ESM_CJS_SHIM_BANNER,
  },
};

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function main() {
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  const coreEntry = firstExisting([
    path.join(coreDir, "src", "server", "index.ts"),
    path.join(coreDir, "src", "index.ts"),
  ]);
  if (!coreEntry) {
    throw new Error("Missing core server entry (src/server/index.ts)");
  }

  const cliEntry = firstExisting([path.join(coreDir, "src", "cli", "index.ts")]);
  const runtimeChunkEntry = firstExisting([
    path.join(coreDir, "src", "server", "runtime-bootstrap.ts"),
  ]);
  const piChunkEntry = firstExisting([
    path.join(coreDir, "src", "pi", "pi-chunk.ts"),
  ]);
  const imageResizeWorkerEntry = path.join(
    nodeModulesDir,
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "utils",
    "image-resize-worker.js",
  );

  const buildTasks = [];

  // 1. Bare Core daemon entry (MUST NOT statically bundle Pi SDK or heavy runtime chunk)
  buildTasks.push(
    build({
      ...commonBuildOptions,
      entryPoints: [coreEntry],
      outfile: path.join(distDir, "core.mjs"),
      external: [
        "./core-runtime.mjs",
        "./pi-chunk.mjs",
        "@earendil-works/pi-coding-agent",
        "sharp",
      ],
    }),
  );

  // 2. Optional lazy-loaded Core runtime chunk
  if (runtimeChunkEntry) {
    buildTasks.push(
      build({
        ...commonBuildOptions,
        entryPoints: [runtimeChunkEntry],
        outfile: path.join(distDir, "core-runtime.mjs"),
        external: [
          "./pi-chunk.mjs",
          "@earendil-works/pi-coding-agent",
          "sharp",
        ],
      }),
    );
  }

  // 3. CLI entry (anyscreendive / asd)
  if (cliEntry) {
    buildTasks.push(
      build({
        ...commonBuildOptions,
        entryPoints: [cliEntry],
        outfile: path.join(distDir, "cli.mjs"),
        banner: {
          js: `#!/usr/bin/env node\n${ESM_CJS_SHIM_BANNER}`,
        },
        external: [
          "./core-runtime.mjs",
          "./pi-chunk.mjs",
          "@earendil-works/pi-coding-agent",
          "sharp",
        ],
      }),
    );
  }

  // 4. Lazy-loaded Pi SDK chunk
  if (piChunkEntry) {
    buildTasks.push(
      build({
        ...commonBuildOptions,
        entryPoints: [piChunkEntry],
        outfile: path.join(distDir, "pi-chunk.mjs"),
        external: ["sharp"],
      }),
    );
  }

  for (const name of ["tls", "acme"]) {
    buildTasks.push(
      build({
        ...commonBuildOptions,
        entryPoints: [path.join(coreDir, "src", "server", `${name}.ts`)],
        outfile: path.join(distDir, `${name}-chunk.mjs`),
      }),
    );
  }
  buildTasks.push(build({
    ...commonBuildOptions,
    entryPoints: [path.join(coreDir, "src", "services", "image-ops-worker.ts")],
    outfile: path.join(distDir, "image-ops-worker.js"),
    external: ["sharp"],
  }));

  await Promise.all(buildTasks);

  // 5. Copy optional Pi image resize worker & WASM/native prebuilds when installed
  const cliOut = path.join(distDir, "cli.mjs");
  if (process.platform !== "win32" && existsSync(cliOut)) {
    chmodSync(cliOut, 0o755);
  }
  if (existsSync(imageResizeWorkerEntry)) {
    cpSync(imageResizeWorkerEntry, path.join(distDir, "image-resize-worker.js"));
  }

  writeFileSync(
    path.join(distDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@anyscreendive/core-dist",
        version: "0.1.0",
        private: true,
        type: "module",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const wasmAssets = [
    {
      src: path.join(nodeModulesDir, "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm"),
      dest: path.join(distDir, "photon_rs_bg.wasm"),
    },
    {
      src: path.join(nodeModulesDir, "quickjs-wasi", "quickjs.wasm"),
      dest: path.join(distDir, "quickjs.wasm"),
    },
  ];
  for (const asset of wasmAssets) {
    if (existsSync(asset.src)) {
      cpSync(asset.src, asset.dest);
    }
  }

  const piTuiNativeSrc = path.join(nodeModulesDir, "@earendil-works", "pi-tui", "native");
  if (existsSync(piTuiNativeSrc)) {
    cpSync(piTuiNativeSrc, path.join(distDir, "native"), { recursive: true });
  }
}

await main();
