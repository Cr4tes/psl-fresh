#!/usr/bin/env node
/*
 * End-to-end smoke test for the PSL language server.
 *
 * Spawns lsp/server.js as a real child process and speaks LSP over stdio,
 * exactly as an editor would. Every assertion is on bytes that came back
 * through the pipe, so this proves the transport + handlers together, not
 * the handlers in isolation.
 */
"use strict";

const { spawn } = require("child_process");
const path = require("path");
const assert = require("assert");

const SERVER = path.resolve(__dirname, "..", "server.js");

const SRC = `#PACKAGE Test.Pkg
#CLASSDEF extends Base
public void runASampleJob(String input)
    type String name = "x"
    if name = "x" {
        quit
    }
`;

const URI = "file:///tmp/psl-test/Sample.PROC";

let buffer = Buffer.alloc(0);
const responses = new Map();
let diagnostics = [];
let nextId = 1;
const pending = [];

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  child.stdin.write(body);
}

// A dead server must fail the suite, not hang it. Every wait gets a deadline:
// if the child exits or the timer fires, the pending promise rejects and the
// run reports which step never answered. Without this a server killed by a
// bad flag (e.g. --permission on Node 22) blocks until the CI job times out
// and the log says nothing useful.
const WAIT_MS = Number(process.env.PSL_TEST_TIMEOUT_MS || 10000);
let childExit = null;

function deadline(promise, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${WAIT_MS}ms waiting for ${what}`));
    }, WAIT_MS);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function request(method, params) {
  const id = nextId++;
  const p = new Promise((resolve) => responses.set(id, resolve));
  send({ jsonrpc: "2.0", id, method, params });
  return deadline(p, `${method} response`);
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function waitForDiagnostics() {
  const p = new Promise((resolve) => pending.push(resolve));
  return deadline(p, "diagnostics notification");
}

const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"] });

child.on("exit", (code, signal) => {
  childExit = { code, signal };
  // Nothing will answer now; the per-wait deadlines turn that into a named
  // failure. Record the exit so a failure message can say why.
  if (code !== 0) {
    console.error(
      `[smoke] server exited early (code=${code} signal=${signal || "none"})`
    );
  }
});

child.stdout.on("data", (chunk) => {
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

    if (msg.method === "textDocument/publishDiagnostics") {
      diagnostics = msg.params.diagnostics;
      const r = pending.shift();
      if (r) r();
    } else if (msg.id !== undefined && responses.has(msg.id)) {
      responses.get(msg.id)(msg.result);
      responses.delete(msg.id);
    }
  }
});

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(["PASS", name]);
  } catch (err) {
    results.push(["FAIL", name, err.message]);
  }
}

(async () => {
  const init = await request("initialize", {
    processId: process.pid,
    rootUri: "file:///tmp/psl-test",
    capabilities: {},
  });
  notify("initialized", {});

  check("initialize advertises documentSymbol", () => {
    assert.strictEqual(init.capabilities.documentSymbolProvider, true);
  });
  check("initialize advertises signatureHelp", () => {
    assert.ok(init.capabilities.signatureHelpProvider);
  });

  const diagWait = waitForDiagnostics();
  notify("textDocument/didOpen", {
    textDocument: { uri: URI, languageId: "psl", version: 1, text: SRC },
  });
  await diagWait;

  check("publishes at least one diagnostic for undocumented label", () => {
    assert.ok(diagnostics.length >= 1, `got ${diagnostics.length}`);
  });
  check("diagnostic carries a rule code", () => {
    assert.ok(diagnostics.some((d) => d.code), "no code/ruleName present");
  });

  const symbols = await request("textDocument/documentSymbol", { textDocument: { uri: URI } });
  check("documentSymbol finds the method", () => {
    assert.strictEqual(symbols.length, 1);
    assert.strictEqual(symbols[0].name, "runASampleJob");
    assert.strictEqual(symbols[0].kind, 6);
  });

  const hover = await request("textDocument/hover", {
    textDocument: { uri: URI },
    position: { line: 2, character: 14 },
  });
  check("hover returns a markdown signature", () => {
    assert.ok(hover, "hover returned null");
    assert.ok(hover.contents.value.includes("runASampleJob"));
    assert.ok(hover.contents.value.includes("String input"));
  });

  const def = await request("textDocument/definition", {
    textDocument: { uri: URI },
    position: { line: 2, character: 14 },
  });
  check("definition resolves within file", () => {
    assert.ok(def, "definition returned null");
    assert.strictEqual(def.uri, URI);
  });

  const comp = await request("textDocument/completion", { textDocument: { uri: URI } });
  check("completion offers keywords and file members", () => {
    const labels = comp.items.map((i) => i.label);
    assert.ok(labels.includes("if"), "missing keyword");
    assert.ok(labels.includes("runASampleJob"), "missing file member");
    assert.ok(labels.includes("String"), "missing language type");
  });

  const sig = await request("textDocument/signatureHelp", {
    textDocument: { uri: URI },
    position: { line: 2, character: 12 },
  });
  check("signatureHelp stays null outside a call", () => {
    assert.strictEqual(sig, null);
  });

  // Now type a call to the method and ask inside the parens.
  const SRC2 = SRC + "    runASampleJob(\n";
  const diagWait2 = waitForDiagnostics();
  notify("textDocument/didChange", {
    textDocument: { uri: URI, version: 2 },
    contentChanges: [{ text: SRC2 }],
  });
  await diagWait2;

  const sig2 = await request("textDocument/signatureHelp", {
    textDocument: { uri: URI },
    position: { line: 7, character: 18 },
  });
  check("signatureHelp resolves a declared method", () => {
    assert.ok(sig2, "signatureHelp returned null inside a call");
    assert.ok(sig2.signatures[0].label.includes("String input"));
  });

  const shut = await request("shutdown", null);
  check("shutdown returns null", () => assert.strictEqual(shut, null));
  notify("exit", {});

  child.on("exit", (code) => {
    check("server exits 0 on exit notification", () => assert.strictEqual(code, 0));
    finish();
  });
  setTimeout(finish, 3000);
})().catch((err) => {
  console.error("harness error:", err);
  process.exit(2);
});

let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  let failed = 0;
  for (const [state, name, msg] of results) {
    console.log(`${state}  ${name}${msg ? `\n      ${msg}` : ""}`);
    if (state === "FAIL") failed++;
  }
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
