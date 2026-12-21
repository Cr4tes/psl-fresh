#!/usr/bin/env node
/*
 * Proves the language server works under Node's permission model.
 *
 * Runs the unmodified lsp/test/smoke.js, but intercepts child_process.spawn so
 * the server it launches gets --permission with filesystem read access limited
 * to the project and the test's scratch directory. If the 12 smoke checks pass,
 * the documented sandbox flags are proven sufficient, not just plausible.
 *
 * Usage: node lsp/test/perm-sandbox.js
 */
"use strict";

const cp = require("child_process");
const path = require("path");
const { detect } = require("./perm-flags");

const PROJ = path.resolve(__dirname, "..", "..");

// Node 20/21 call the flag --experimental-permission; 24 calls it --permission.
// Hardcoding one spelling makes this suite skip (or crash) on the other half of
// the CI matrix, so ask the binary.
const BASE = detect();
if (!BASE) {
  console.error("[perm-controls] no permission model on this node; nothing to prove");
  process.exit(77); // 77 = skipped, distinct from a failing control
}

// PSL_PERM_ALLOW overrides the granted roots (colon-separated) so the flag set
// can be tested at its tightest, not just at a comfortable default.
const ALLOW = (process.env.PSL_PERM_ALLOW || `${PROJ}:/tmp/psl-test`)
  .split(":")
  .filter(Boolean);

const realSpawn = cp.spawn;
cp.spawn = function (file, args, opts) {
  if (file === process.execPath && Array.isArray(args)) {
    args = [
      ...BASE,
      ...ALLOW.map((p) => `--allow-fs-read=${p}`),
      ...args,
    ];
    console.error("[perm-sandbox] server argv:", args.join(" "));
  }
  return realSpawn.call(this, file, args, opts);
};

require(path.join(__dirname, "smoke.js"));
