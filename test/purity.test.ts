// The portability claims, enforced: the library imports no packages, and the core never reads
// the clock, randomness or any platform API. Time and text metrics are injected by the host.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** Source with comments removed, so prose about "the document" does not trip the checks. */
const code = (path: string) => readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

test("src/ imports nothing but its own files", () => {
  for (const f of files(SRC)) {
    for (const m of code(f).matchAll(/from\s+"([^"]+)"/g)) {
      assert.ok(m[1].startsWith("."), `${f} imports the package "${m[1]}"`);
    }
  }
});

test("src/core reads no clock, no randomness and no platform API", () => {
  const banned = [
    /\bDate\.now\(/,
    /\bnew Date\(\s*\)/,
    /\bMath\.random\b/,
    /\bperformance\./,
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    // Member access, so the word "window" in a message does not count.
    /\b(window|document|navigator|globalThis)\s*[.[]/,
    /\btoLocale\w*\(/,
    /\bIntl\./,
  ];
  for (const f of files(join(SRC, "core"))) {
    const text = code(f);
    for (const re of banned) assert.ok(!re.test(text), `${f} uses ${re.source}`);
  }
});
