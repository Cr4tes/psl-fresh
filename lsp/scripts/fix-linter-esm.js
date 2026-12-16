#!/usr/bin/env node
/*
 * Repair @profile-psl/psl-linter's published build.
 *
 * Version 2.1.0 ships nine modules whose internal ESM imports omit the `.js`
 * extension (e.g. `from "./api"`). Node's ESM resolver requires the extension,
 * so importing the package throws ERR_MODULE_NOT_FOUND. The
 * `--experimental-specifier-resolution=node` flag that used to paper over this
 * was removed, so on current Node the package is simply unusable as published.
 *
 * This script rewrites relative specifiers that have no extension to add `.js`.
 * It only touches relative imports (`./` or `../`) that resolve to a sibling
 * `.js` file, so it is a no-op on a fixed build and cannot mangle package
 * names or already-correct specifiers.
 *
 * Run from the postinstall hook, or by hand: `node scripts/fix-linter-esm.js`.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "node_modules", "@profile-psl");

// Both published packages have unextended relative ESM imports on current
// Node. Repair the linter, then the parser, then any other @profile-psl dir.
const PREFERRED = ["psl-linter", "psl-parser"];

const SPECIFIER_RE = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.[^"']*)\2/g;

function hasExtension(spec) {
  const base = spec.split("/").pop();
  return base.includes(".");
}

function fixFile(file) {
  const src = fs.readFileSync(file, "utf8");
  let changed = 0;

  const out = src.replace(SPECIFIER_RE, (whole, lead, quote, spec) => {
    if (hasExtension(spec)) return whole;
    const candidate = path.resolve(path.dirname(file), `${spec}.js`);
    if (!fs.existsSync(candidate)) return whole; // don't invent a target
    changed++;
    return `${lead}${quote}${spec}.js${quote}`;
  });

  if (changed > 0) {
    fs.writeFileSync(file, out, "utf8");
    console.log(`fixed ${changed} specifier(s) in ${path.relative(ROOT, file)}`);
  }
  return changed;
}

function walk(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += walk(full);
    else if (entry.name.endsWith(".js")) total += fixFile(full);
  }
  return total;
}

if (!fs.existsSync(ROOT)) {
  // Dependencies are optional at pack-install time; don't fail the install.
  console.log("@profile-psl packages not installed; nothing to fix.");
  process.exit(0);
}

const targets = PREFERRED.filter((d) => fs.existsSync(path.join(ROOT, d))).map((d) =>
  path.join(ROOT, d)
);
for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
  if (!entry.isDirectory() || PREFERRED.includes(entry.name)) continue;
  targets.push(path.join(ROOT, entry.name));
}

let total = 0;
for (const dir of targets) {
  const n = walk(dir);
  total += n;
  if (n) console.log(`${path.basename(dir)}: ${n} specifier(s) fixed`);
}
console.log(
  total ? `@profile-psl repaired (${total} specifier(s) total).` : "@profile-psl already valid."
);
