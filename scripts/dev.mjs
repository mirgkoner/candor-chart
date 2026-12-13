// Rebuilds on change and runs the server. No bundler dev server, no HMR: reload the page.
import { spawn } from "node:child_process";
const run = (cmd, args) => spawn(cmd, args, { stdio: "inherit", shell: true });
run("node", ["scripts/build.mjs", "--watch"]);
run("npx", ["tsx", "watch", "server/index.ts"]);
