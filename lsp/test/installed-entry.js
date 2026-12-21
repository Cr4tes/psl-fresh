#!/usr/bin/env node
/*
 * End-to-end check of the shipped configuration.
 *
 * Reads the lsp entry that merge-config.py actually produces, spawns the server
 * with exactly that command and argv, and drives it over stdio. This is the
 * question that matters for a release: does the entry we install work, with the
 * tree we ship, on this Node — not does a hand-written argv work.
 *
 * Usage: node lsp/test/installed-entry.js <install-root>
 */
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const LANG = "profile scripting language";

let buffer = Buffer.alloc(0);
let nextId = 1;
const responses = new Map();
let diagResolve = null;
let diagnostics = null;

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  proc.stdin.write(body);
}

const request = (method, params) => {
  const id = nextId++;
  return new Promise((resolve) => {
    responses.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
};

const notify = (method, params) => send({ jsonrpc: "2.0", method, params });

// Read the entry from a freshly merged config, so this tests the real output.
const cfgPath = path.join(ROOT, "config-for-test.json");
fs.rmSync(cfgPath, { force: true });
const merge = require("child_process").spawnSync(
  "python3",
  [path.join(ROOT, "scripts", "merge-config.py"), cfgPath, ROOT],
  { encoding: "utf8" }
);
if (merge.status !== 0) {
  console.error("merge-config.py failed:", merge.stderr || merge.stdout);
  process.exit(1);
}
const entry = JSON.parse(fs.readFileSync(cfgPath, "utf8")).lsp[LANG][0];
fs.rmSync(cfgPath, { force: true });

console.log("installed entry:", JSON.stringify(entry));

const proc = spawn(entry.command, entry.args, { stdio: ["pipe", "pipe", "inherit"] });

proc.stdout.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const sep = buffer.indexOf("\r\n\r\n");
    if (sep < 0) return;
    const header = buffer.subarray(0, sep).toString("ascii");
    const m = /Content-Length:\s*(\d+)/i.exec(header);
    if (!m) {
      buffer = buffer.subarray(sep + 4);
      continue;
    }
    const len = parseInt(m[1], 10);
    const start = sep + 4;
    if (buffer.length < start + len) return;
    const msg = JSON.parse(buffer.subarray(start, start + len).toString("utf8"));
    buffer = buffer.subarray(start + len);

    if (msg.id !== undefined && responses.has(msg.id)) {
      responses.get(msg.id)(msg.result);
      responses.delete(msg.id);
    } else if (msg.method === "textDocument/publishDiagnostics") {
      diagnostics = msg.params.diagnostics;
      if (diagResolve) diagResolve(diagnostics);
    }
  }
});

const waitDiagnostics = () =>
  diagnostics ? Promise.resolve(diagnostics) : new Promise((r) => (diagResolve = r));

const SRC = `#PACKAGE Test.Pkg
public void runASampleJob(String input)
    type String name = "x"
    if name = "x" {
        quit
    }
`;
const URI = "file:///tmp/psl-test/Sample.PROC";

(async () => {
  let failed = 0;
  const check = (name, ok) => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
    if (!ok) failed++;
  };

  const init = await request("initialize", {
    processId: process.pid,
    rootUri: null,
    capabilities: {},
    workspaceFolders: null,
  });
  check("initialize returned capabilities", !!init && !!init.capabilities);

  notify("initialized", {});
  notify("textDocument/didOpen", {
    textDocument: { uri: URI, languageId: "psl", version: 1, text: SRC },
  });

  const diags = await waitDiagnostics();
  check("server publishes diagnostics", Array.isArray(diags) && diags.length > 0);

  const hover = await request("textDocument/hover", {
    textDocument: { uri: URI },
    position: { line: 1, character: 15 },
  });
  check("hover works", !!hover && !!hover.contents);

  check("server still alive (not killed by sandbox)", proc.exitCode === null);

  await request("shutdown", null);
  notify("exit", null);

  setTimeout(() => {
    console.log(failed === 0 ? "\nInstalled entry works." : `\n${failed} check(s) failed.`);
    process.exit(failed === 0 ? 0 : 1);
  }, 300);
})();

proc.on("error", (e) => {
  console.error("spawn failed:", e.message);
  process.exit(1);
});
