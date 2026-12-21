/*
 * Pick the permission-model flag this Node actually understands.
 *
 * The flag was born as --experimental-permission in Node 20 and renamed to
 * --permission in 24. Hardcoding either one means the sandbox tests either
 * crash or silently skip on half the matrix, which is how a security control
 * becomes decorative. So ask the binary instead of parsing its version.
 *
 * Returns an array of leading flags (possibly empty), or null when this Node
 * has no permission model at all.
 */
"use strict";

const cp = require("child_process");

const CANDIDATES = ["--permission", "--experimental-permission"];

let cached;

function detect() {
  if (cached !== undefined) return cached;
  for (const flag of CANDIDATES) {
    const r = cp.spawnSync(process.execPath, [flag, "-e", ""], {
      encoding: "utf8",
    });
    // An accepted flag exits 0. An unknown one exits non-zero with
    // ERR_UNKNOWN_... or "bad option" in stderr.
    if (r.status === 0) {
      cached = [flag];
      return cached;
    }
  }
  cached = null;
  return cached;
}

module.exports = { detect };

if (require.main === module) {
  const flags = detect();
  if (!flags) {
    console.log("no permission model on this node");
    process.exit(1);
  }
  console.log(flags.join(" "));
}
