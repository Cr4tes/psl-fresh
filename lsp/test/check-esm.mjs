#!/usr/bin/env node
/*
 * Verify that every relative import/export in the bundled @profile-psl
 * packages carries a file extension.
 *
 * The published packages are not loadable as shipped: they contain ESM
 * specifiers like "./parser", which Node's ESM resolver rejects. CI runs
 * lsp/scripts/fix-linter-esm.js to repair them, and this script proves the
 * repair actually took. A silent regression here means the language server
 * fails to start for every user, so it is a hard failure rather than a warning.
 *
 * Usage:  node lsp/test/check-esm.mjs [<node_modules-root>]
 * Exit:   0 all specifiers are resolvable, 1 otherwise
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const root = process.argv[2] || path.join(HERE, "..", "node_modules", "@profile-psl");

// `from "..."`, `import("...")`, and bare `import "..."` statements.
const PATTERNS = [
  /\bfrom\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /^\s*import\s+["']([^"']+)["']/gm,
];

const problems = [];
let checkedFiles = 0;
let checkedSpecifiers = 0;

function relative(spec) {
  return spec.startsWith("./") || spec.startsWith("../");
}

/** True when the specifier already names a concrete file or has an extension. */
function hasExtension(spec) {
  const base = spec.split("/").pop() || "";
  return base.includes(".");
}

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Never descend into nested dependency trees.
      if (entry.name === "node_modules") continue;
      walk(full);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      check(full);
    }
  }
}

function check(file) {
  checkedFiles++;
  const text = fs.readFileSync(file, "utf8");
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const spec = m[1];
      if (!relative(spec)) continue;
      checkedSpecifiers++;
      if (hasExtension(spec)) continue;
      const line = text.slice(0, m.index).split("\n").length;
      problems.push(`${path.relative(process.cwd(), file)}:${line}  ${spec}`);
    }
  }
}

if (!fs.existsSync(root)) {
  console.error(`not found: ${root}`);
  console.error("Install dependencies first (npm ci in lsp/).");
  process.exit(2);
}

walk(root);

if (problems.length) {
  console.error("Extensionless relative specifiers remain:");
  for (const p of problems) console.error(`  ${p}`);
  console.error(
    `\n${problems.length} of ${checkedSpecifiers} specifiers ` +
      `across ${checkedFiles} files are unresolved.`
  );
  process.exit(1);
}

console.log(
  `ESM specifiers OK: ${checkedSpecifiers} relative specifiers in ` +
    `${checkedFiles} files all resolve.`
);
