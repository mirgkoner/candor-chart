// Library + demo build with esbuild only. Output:
//   dist/lib/chart.esm.js   ES module for bundlers and <script type="module">
//   dist/lib/chart.iife.js  global `TDChart` for a plain <script> tag
//   dist/demo/*.js          demo pages
import { build, context } from "esbuild";

const watch = process.argv.includes("--watch");
const common = { bundle: true, sourcemap: true, target: "es2020", logLevel: "info" };
const builds = [
  { ...common, entryPoints: ["src/index.ts"], outfile: "dist/lib/chart.esm.js", format: "esm" },
  { ...common, entryPoints: ["src/index.ts"], outfile: "dist/lib/chart.iife.js", format: "iife", globalName: "TDChart", minify: true },
  { ...common, entryPoints: ["demo/main.ts", "demo/harness.ts"], outdir: "dist/demo", format: "esm" },
];
if (watch) for (const b of builds) await (await context(b)).watch();
else await Promise.all(builds.map((b) => build(b)));
