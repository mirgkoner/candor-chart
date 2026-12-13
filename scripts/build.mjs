// Library + demo build with esbuild only. Output:
//   dist/lib/candor.esm.js   ES module for bundlers and <script type="module">
//   dist/lib/candor.iife.js  global `Candor` for a plain <script> tag
//   dist/demo/*.js          demo pages
import { build, context } from "esbuild";

const watch = process.argv.includes("--watch");
const common = { bundle: true, sourcemap: true, target: "es2020", logLevel: "info" };
const builds = [
  { ...common, entryPoints: ["src/index.ts"], outfile: "dist/lib/candor.esm.js", format: "esm" },
  { ...common, entryPoints: ["src/iife.ts"], outfile: "dist/lib/candor.iife.js", format: "iife", globalName: "Candor", minify: true },
  { ...common, entryPoints: ["demo/main.ts", "demo/harness.ts"], outdir: "dist/demo", format: "esm" },
];
if (watch) for (const b of builds) await (await context(b)).watch();
else await Promise.all(builds.map((b) => build(b)));
