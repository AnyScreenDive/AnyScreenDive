import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { build } from "esbuild";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "dist");
const tailwindBin = path.join(__dirname, "node_modules", ".bin", "tailwindcss");

const cliArgs = new Set(process.argv.slice(2));
const precompress = !cliArgs.has("--no-compress") && process.env.WORKBENCH_PRECOMPRESS !== "0";
const fastCompress = cliArgs.has("--fast-compress") || process.env.WEB_COMPRESS_FAST === "1";

fs.mkdirSync(outDir, { recursive: true });

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs>
    <linearGradient id="asdFrame" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="100%" stop-color="#007aff"/>
    </linearGradient>
  </defs>
  <rect x="6" y="10" width="52" height="44" rx="12" fill="url(#asdFrame)"/>
  <rect x="13" y="17" width="38" height="30" rx="6" fill="#0f172a" fill-opacity="0.24"/>
  <path d="M22 25 L42 32 L31 35.5 L28 43 Z" fill="#ffffff"/>
</svg>\n`;

const MANIFEST_JSON = JSON.stringify(
  {
    name: "AnyScreenDive",
    short_name: "AnyScreenDive",
    description: "AnyScreenDive Open-Source AI Screen Automation Workbench",
    start_url: "/",
    display: "standalone",
    background_color: "#f5f5f7",
    theme_color: "#007aff",
    icons: [{ src: "./favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
  },
  null,
  2,
);

function renderIndexHtml(jsHash, cssHash) {
  return `<!doctype html>
<html lang="en" data-host="web-workbench">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AnyScreenDive</title>
  <link rel="icon" type="image/svg+xml" href="./favicon.svg" />
  <link rel="manifest" href="./manifest.webmanifest" />
  <script>
    (function () {
      var pref = "system";
      try { pref = localStorage.getItem("anyscreendive.theme") || "system"; } catch (e) {}
      var sp = new URLSearchParams(location.search);
      var hp = new URLSearchParams((location.hash.split("?")[1] || ""));
      var qTheme = (hp.get("theme") || sp.get("theme") || "").toLowerCase();
      var resolved = qTheme === "dark" || qTheme === "light"
        ? qTheme
        : (pref === "dark" || pref === "light"
          ? pref
          : (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
      document.documentElement.dataset.theme = resolved;
      document.documentElement.dataset.themePref = pref;
      var lang = "en";
      try { lang = localStorage.getItem("anyscreendive.lang") || "en"; } catch (e) {}
      document.documentElement.lang = lang === "zh-CN" ? "zh-CN" : "en";
    })();
  </script>
  <link rel="stylesheet" href="./workbench.css?v=${cssHash}" />
</head>
<body>
  <div id="root"></div>
  <script type="module" src="./workbench.js?v=${jsHash}"></script>
</body>
</html>\n`;
}

const workerEntry = path.join(__dirname, "src", "workers", "media-worker.ts");

async function buildCombinedCss() {
  const tokensCss = fs.readFileSync(path.join(__dirname, "src", "styles", "tokens.css"), "utf8");
  const { stdout: compiledWorkbenchCss } = await execFileAsync(
    tailwindBin,
    ["-i", path.join(__dirname, "src", "styles", "workbench.css"), "--minify"],
    { cwd: __dirname, maxBuffer: 16 * 1024 * 1024 },
  );
  const combinedCssSource = `@layer tokens, workbench;\n${tokensCss}\n${compiledWorkbenchCss}\n`;
  await build({
    stdin: {
      contents: combinedCssSource,
      resolveDir: __dirname,
      loader: "css",
      sourcefile: "workbench.combined.css",
    },
    bundle: true,
    minify: true,
    outfile: path.join(outDir, "workbench.css"),
  });
}

const [workbenchResult] = await Promise.all([
  build({
    entryPoints: [path.join(__dirname, "src", "main.tsx")],
    bundle: true,
    minify: true,
    metafile: true,
    format: "esm",
    platform: "browser",
    target: ["safari17", "chrome115", "es2022"],
    jsx: "automatic",
    jsxImportSource: "react",
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: path.join(outDir, "workbench.js"),
  }),
  build({
    entryPoints: [workerEntry],
    bundle: true,
    minify: true,
    format: "iife",
    platform: "browser",
    target: ["safari17", "chrome115", "es2022"],
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: path.join(outDir, "media-worker.js"),
  }),
  buildCombinedCss(),
]);

// Ensure strictly ONE React 19 copy is bundled
const inputPaths = Object.keys(workbenchResult.metafile?.inputs ?? {});
const reactInputs = inputPaths.filter((k) =>
  /node_modules\/react\/(index\.js|cjs\/react\.production\.js)$/.test(k),
);
const reactRoots = new Set(reactInputs.map((k) => k.split("node_modules/react/")[0]));
if (reactRoots.size !== 1) {
  throw new Error(`Expected strictly 1 React root in workbench.js, got: ${Array.from(reactRoots).join(", ")}`);
}

const hashOf = (file) =>
  createHash("sha256").update(fs.readFileSync(path.join(outDir, file))).digest("hex").slice(0, 10);

fs.writeFileSync(path.join(outDir, "favicon.svg"), FAVICON_SVG, "utf8");
fs.writeFileSync(path.join(outDir, "manifest.webmanifest"), `${MANIFEST_JSON}\n`, "utf8");
fs.writeFileSync(
  path.join(outDir, "index.html"),
  renderIndexHtml(hashOf("workbench.js"), hashOf("workbench.css")),
  "utf8",
);

const assetFiles = [
  "workbench.js",
  "workbench.css",
  "media-worker.js",
  "index.html",
  "favicon.svg",
  "manifest.webmanifest",
];

const brotliQuality = fastCompress ? 4 : 11;
const gzipLevel = fastCompress ? 1 : 9;
let totalBr = 0;
let totalGz = 0;
if (precompress) {
  for (const fileName of assetFiles) {
    const filePath = path.join(outDir, fileName);
    const raw = fs.readFileSync(filePath);
    const br = brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality },
    });
    const gz = gzipSync(raw, { level: gzipLevel });
    fs.writeFileSync(`${filePath}.br`, br);
    fs.writeFileSync(`${filePath}.gz`, gz);
    totalBr += br.byteLength;
    totalGz += gz.byteLength;
  }
}

const kb = (f) => `${(fs.statSync(path.join(outDir, f)).size / 1024).toFixed(1)}KB`;
console.log(
  `[build-workbench] js=${kb("workbench.js")} css=${kb("workbench.css")} worker=${kb("media-worker.js")}` +
    (precompress ? ` (br=${(totalBr / 1024).toFixed(1)}KB gz=${(totalGz / 1024).toFixed(1)}KB)` : ""),
);
