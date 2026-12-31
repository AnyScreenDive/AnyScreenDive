import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { build } from "esbuild";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "dist");
const require = createRequire(import.meta.url);
const tailwindPackage = require.resolve("@tailwindcss/cli/package.json");
const { bin } = require(tailwindPackage);
const tailwindBin = path.resolve(path.dirname(tailwindPackage), typeof bin === "string" ? bin : bin.tailwindcss);

const cliArgs = new Set(process.argv.slice(2));
const precompress = !cliArgs.has("--no-compress") && process.env.WORKBENCH_PRECOMPRESS !== "0";
const fastCompress = cliArgs.has("--fast-compress") || process.env.WEB_COMPRESS_FAST === "1";

fs.mkdirSync(outDir, { recursive: true });

function buildScallopedOrbPath(cx = 32, cy = 32, lobes = 8, amplitude = 0.095, rMax = 29) {
  const baseRadius = rMax / (1 + amplitude);
  const parts = [];
  for (let i = 0; i <= 96; i++) {
    const theta = (i / 96) * Math.PI * 2;
    const r = baseRadius * (1 + amplitude * Math.cos(lobes * theta));
    parts.push(`${i === 0 ? "M" : "L"}${(cx + Math.cos(theta) * r).toFixed(2)} ${(cy + Math.sin(theta) * r).toFixed(2)}`);
  }
  return `${parts.join(" ")} Z`;
}

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs>
    <radialGradient id="asdOrbFill" cx="36%" cy="28%" r="68%">
      <stop offset="0%" stop-color="#b8f5ff"/><stop offset="48%" stop-color="#2eadff"/><stop offset="100%" stop-color="#055cdb"/>
    </radialGradient>
    <linearGradient id="asdOrbRim" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.9"/><stop offset="100%" stop-color="#85e0ff" stop-opacity="0.3"/>
    </linearGradient>
  </defs>
  <path d="${buildScallopedOrbPath()}" fill="url(#asdOrbFill)" stroke="url(#asdOrbRim)" stroke-width="2.2"/>
  <path d="M20.2 20.2 L44.3 29.7 L33.4 33.6 L29.5 44.5 Z" fill="#ffffff" fill-opacity="0.96"/>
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
const chatCssEntry = path.join(__dirname, "src", "chat", "styles", "index.css");
const reportViewerEntry = path.join(__dirname, "src", "report-viewer", "index.ts");
const reportViewerCssEntry = path.join(__dirname, "src", "report-viewer", "styles.css");
const hasChatCss = fs.existsSync(chatCssEntry);
const hasReportViewer = fs.existsSync(reportViewerEntry);
const hasReportViewerCss = fs.existsSync(reportViewerCssEntry);

async function runTailwind(inputPath, cwd = __dirname) {
  const { stdout } = await execFileAsync(process.execPath, [tailwindBin, "-i", inputPath, "--minify"], {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

async function buildCombinedCss() {
  const tokensCss = fs.readFileSync(path.join(__dirname, "src", "styles", "tokens.css"), "utf8");
  const [compiledChatCss, compiledWorkbenchCss] = await Promise.all([
    hasChatCss ? runTailwind(chatCssEntry, path.join(__dirname, "src", "chat")) : Promise.resolve(""),
    runTailwind(path.join(__dirname, "src", "styles", "workbench.css"), __dirname),
  ]);
  const combinedCssSource = `@layer tokens, chat, workbench;\n${tokensCss}\n${compiledChatCss}\n${compiledWorkbenchCss}\n`;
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

async function buildReportViewer() {
  if (!hasReportViewer) return;
  const tasks = [
    build({
      entryPoints: [reportViewerEntry],
      bundle: true,
      minify: true,
      format: "iife",
      platform: "browser",
      target: ["safari17", "chrome115", "es2022"],
      define: { "process.env.NODE_ENV": '"production"' },
      outfile: path.join(outDir, "report-viewer.js"),
    }),
  ];
  if (hasReportViewerCss) {
    tasks.push(
      runTailwind(reportViewerCssEntry, path.join(__dirname, "src", "report-viewer")).then((css) => {
        fs.writeFileSync(path.join(outDir, "report-viewer.css"), css, "utf8");
      }),
    );
  }
  await Promise.all(tasks);
}

// CSS is compiled via Tailwind above, so skip direct `.css` imports inside JS bundling.
const ignoreCssPlugin = {
  name: "ignore-css-imports",
  setup(b) {
    b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: "ignore-css" }));
    b.onLoad({ filter: /.*/, namespace: "ignore-css" }, () => ({ contents: "", loader: "js" }));
  },
};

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
    plugins: [ignoreCssPlugin],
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
  buildReportViewer(),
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
  ...(hasReportViewer ? ["report-viewer.js", ...(hasReportViewerCss ? ["report-viewer.css"] : [])] : []),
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
    (hasReportViewer ? ` report=${kb("report-viewer.js")}` : "") +
    (precompress ? ` (br=${(totalBr / 1024).toFixed(1)}KB gz=${(totalGz / 1024).toFixed(1)}KB)` : ""),
);
