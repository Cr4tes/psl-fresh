#!/usr/bin/env node
/*
 * Negative controls for the permission sandbox.
 *
 * A passing test only proves the server works *with* the flags. This proves the
 * flags actually enforce, so the security claim rests on observation rather than
 * trust. Each probe is expected to be DENIED.
 */
"use strict";

const cp = require("child_process");
const path = require("path");
const { detect } = require("./perm-flags");

const PROJ = path.resolve(__dirname, "..", "..");

// Node 20/21 spell the flag --experimental-permission; 24 spells it
// --permission. A hardcoded spelling would make every probe read as
// "FAILED (other)" on the other half of the matrix instead of DENIED, which
// looks like a broken control rather than a broken harness.
const BASE = detect();
if (!BASE) {
  console.log("[perm-controls] no permission model on this node; skipping");
  process.exit(77);
}

const FLAGS = [...BASE, `--allow-fs-read=${PROJ}`, "--allow-fs-read=/tmp/psl-test"];

const probes = [
  ["network (https)", `require("https").get("https://example.com", () => {})`],
  ["child process", `require("child_process").execSync("id")`],
  ["write outside project", `require("fs").writeFileSync("/tmp/perm-pwn.txt", "x")`],
  ["read outside project", `require("fs").readFileSync("/etc/shadow")`],
  ["read allowed path", `require("fs").readFileSync("${PROJ}/lsp/package.json")`],
];

function run(label, code) {
  const r = cp.spawnSync(process.execPath, [...FLAGS, "-e", code], { encoding: "utf8" });
  const out = `${r.stdout}${r.stderr}`;
  const denied = /ERR_ACCESS_DENIED|ERR_PERMISSION_DENIED/.test(out);
  const ok = r.status === 0;
  const verdict = ok ? "ALLOWED" : denied ? "DENIED (permission)" : "FAILED (other)";
  console.log(`${verdict.padEnd(20)} ${label}`);
  if (!ok && !denied) console.log(`    ${out.split("\n").find((l) => l.includes("Error")) || out.trim()}`);
  return { label, verdict };
}

let bad = 0;
const expectDeny = new Set(["network (https)", "child process", "write outside project", "read outside project"]);

for (const [label, code] of probes) {
  const { verdict } = run(label, code);
  const wantDeny = expectDeny.has(label);
  const gotDeny = verdict.startsWith("DENIED");
  if (wantDeny !== gotDeny) bad++;
  void code;
}

console.log(bad === 0 ? "\nAll controls behaved as expected." : `\n${bad} control(s) unexpected.`);
process.exit(bad === 0 ? 0 : 1);
