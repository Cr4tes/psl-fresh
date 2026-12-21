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
  ["child process", `require("child_process").execSync("id")`],
  ["write outside project", `require("fs").writeFileSync("/tmp/perm-pwn.txt", "x")`],
  ["read outside project", `require("fs").readFileSync("/etc/shadow")`],
  ["read allowed path", `require("fs").readFileSync("${PROJ}/lsp/package.json")`],
  // Loopback to a closed port, never the public internet. A probe that reaches
  // out over the network turns the test into a hang when the connection stalls,
  // which is exactly what burned the CI runners for the full 300s budget.
  ["network (loopback)", `require("net").connect(1, "127.0.0.1")`],
];

function run(label, code) {
  // Hard backstop: a probe that blocks must not be able to stall the suite.
  const r = cp.spawnSync(process.execPath, [...FLAGS, "-e", code], {
    encoding: "utf8",
    timeout: 20000,
  });
  const out = `${r.stdout}${r.stderr}`;
  const denied = /ERR_ACCESS_DENIED|ERR_PERMISSION_DENIED/.test(out);
  if (r.error && r.error.code === "ETIMEDOUT") {
    console.log(`${"TIMED OUT".padEnd(20)} ${label}`);
    return { label, verdict: "TIMED OUT" };
  }
  const ok = r.status === 0;
  let verdict;
  if (ok) {
    verdict = "ALLOWED";
  } else if (denied) {
    verdict = "DENIED (permission)";
  } else if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH/.test(out)) {
    // The connect was attempted and the OS answered, so this Node has no net
    // scope. That is a real limit of the control, not a denial: say so.
    verdict = "ATTEMPTED (no net scope)";
  } else {
    verdict = "FAILED (other)";
  }
  console.log(`${verdict.padEnd(20)} ${label}`);
  if (!ok && !denied) console.log(`    ${out.split("\n").find((l) => l.includes("Error")) || out.trim()}`);
  return { label, verdict };
}

let bad = 0;
// Only the filesystem and child-process controls are promised by every Node
// that has a permission model at all. Network confinement arrived later and is
// absent from 22 and 24, so demanding a denial there would fail the build on
// versions we support. It is reported, and README states the limit plainly.
const expectDeny = new Set([
  "child process",
  "write outside project",
  "read outside project",
]);

for (const [label, code] of probes) {
  const { verdict } = run(label, code);
  if (label.startsWith("network")) {
    // Both outcomes are honest and both are useful: different Node lines ship
    // different net-scope coverage. What must never happen is a timeout (the
    // probe stalled) or an unexpected error class.
    if (!/^DENIED|^ATTEMPTED/.test(verdict)) bad++;
    continue;
  }
  const wantDeny = expectDeny.has(label);
  const gotDeny = verdict.startsWith("DENIED");
  if (wantDeny !== gotDeny) bad++;
  void code;
}

console.log("");
if (bad === 0) {
  console.log("All controls behaved as expected.");
} else {
  console.log(`${bad} control(s) unexpected.`);
}
process.exit(bad === 0 ? 0 : 1);
