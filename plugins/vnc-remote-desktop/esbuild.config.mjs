import { build } from "esbuild";

const shared = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  logLevel: "info",
  external: ["sharp", "write-file-atomic", "zod", "p-queue", "@anyscreendive/protocol"],
};

await Promise.all([
  build({
    ...shared,
    entryPoints: ["src/index.ts"],
    outfile: "dist/index.mjs",
  }),
  build({
    ...shared,
    entryPoints: ["src/screenshot-worker.ts"],
    outfile: "dist/screenshot-worker.mjs",
  }),
]);
