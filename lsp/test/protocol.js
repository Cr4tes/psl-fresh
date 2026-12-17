#!/usr/bin/env node
/*
 * Adversarial and edge-case tests for the PSL language server.
 *
 * test/smoke.js proves the happy path works through a real stdio pipe. This
 * file covers what that leaves untested: framing edge cases, unknown methods,
 * unparseable input, documents that were never opened, and the linter's
 * behaviour on code it must not crash on. A language server that throws on bad
 * input takes the user's editor down with it, so these matter more than they
 * look.
 *
 * Run:  node test/protocol.js
 */
"use strict";

const { spawn } = require("child_process");
const path = require("path");
const assert = require("assert");

const SERVER = path.resolve(__dirname, "..", "server.js");

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(["PASS", name]);
  } catch (err) {
    results.push(["FAIL", name, err && err.message]);
  }
}

/** A minimal LSP client over a child process, usable once per test group. */
class Client {
  constructor() {
    this.buffer = Buffer.alloc(0);
    this.responses = new Map();
    this.notifications = [];
    this.nextId = 1;
    this.waiters = [];
    this.child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "pipe"] });
    this.stderr = "";
    this.child.stderr.on("data", (d) => (this.stderr += d.toString()));
    this.child.stdout.on("data", (chunk) => this._onData(chunk));
    this.exited = new Promise((resolve) => this.child.on("exit", resolve));
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const sep = this.buffer.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const header = this.buffer.subarray(0, sep).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        this.buffer = this.buffer.subarray(sep + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      const start = sep + 4;
      if (this.buffer.length < start + len) return;
      const body = this.buffer.subarray(start, start + len).toString("utf8");
      this.buffer = this.buffer.subarray(start + len);

      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      if (msg.method === "textDocument/publishDiagnostics") {
        this.notifications.push(msg);
        const w = this.waiters.shift();
        if (w) w(msg);
      } else if (msg.id !== undefined && this.responses.has(msg.id)) {
        this.responses.get(msg.id)(msg);
        this.responses.delete(msg.id);
      }
    }
  }

  raw(text) {
    this.child.stdin.write(text);
  }

  send(msg) {
    const body = Buffer.from(JSON.stringify(msg), "utf8");
    this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin.write(body);
  }

  request(method, params) {
    const id = this.nextId++;
    const p = new Promise((resolve) => this.responses.set(id, resolve));
    this.send({ jsonrpc: "2.0", id, method, params });
    return p;
  }

  notify(method, params) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  nextDiagnostics(timeoutMs = 3000) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      this.waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  async open(uri, text, languageId = "psl") {
    const wait = this.nextDiagnostics();
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
    return wait;
  }

  async stop() {
    this.notify("exit", {});
    await Promise.race([this.exited, new Promise((r) => setTimeout(r, 2000))]);
    if (this.child.exitCode === null) this.child.kill("SIGKILL");
  }
}

const SAMPLE = `#PACKAGE Test.Pkg
public void runASampleJob(String input)
    type String name = "x"
    if name = "x" {
        quit
    }
`;

(async () => {
  // ---- lifecycle and framing -------------------------------------------
  {
    const c = new Client();
    const init = await c.request("initialize", {
      processId: process.pid,
      rootUri: "file:///tmp/psl-proto",
      capabilities: {},
    });

    check("initialize returns a result, not an error", () => {
      assert.ok(init.result, `got ${JSON.stringify(init)}`);
    });
    check("server advertises its own identity", () => {
      assert.strictEqual(init.result.serverInfo.name, "psl-language-server");
    });
    check("textDocumentSync is full-document replace", () => {
      const sync = init.result.capabilities.textDocumentSync;
      assert.strictEqual(sync.change, 1, "change must be 1 (Full)");
    });
    check("completion advertises trigger characters", () => {
      const trig = init.result.capabilities.completionProvider.triggerCharacters;
      assert.ok(Array.isArray(trig) && trig.length > 0);
    });
    check("signatureHelp triggers on open paren", () => {
      const trig = init.result.capabilities.signatureHelpProvider.triggerCharacters;
      assert.ok(trig.includes("("));
    });

    c.notify("initialized", {});

    // Unknown request must produce MethodNotFound, not a hang or a crash.
    const unknown = await c.request("textDocument/formatting", {
      textDocument: { uri: "file:///tmp/x.PROC" },
      options: { tabSize: 4, insertSpaces: false },
    });
    check("unimplemented request returns MethodNotFound", () => {
      assert.ok(unknown.error, "expected an error object");
      assert.strictEqual(unknown.error.code, -32601);
    });

    // Unknown notification must be ignored silently.
    c.notify("$/setTrace", { value: "verbose" });
    const stillAlive = await c.request("textDocument/completion", {
      textDocument: { uri: "file:///tmp/never-opened.PROC" },
    });
    check("unknown notification does not kill the server", () => {
      assert.ok(stillAlive.result, "server stopped responding after a stray notification");
    });

    // Requests against a document that was never opened must not throw.
    check("completion on an unopened document returns keywords only", () => {
      const labels = stillAlive.result.items.map((i) => i.label);
      assert.ok(labels.includes("if"), "static keywords should still be offered");
    });

    const dormantHover = await c.request("textDocument/hover", {
      textDocument: { uri: "file:///tmp/never-opened.PROC" },
      position: { line: 0, character: 0 },
    });
    check("hover on an unopened document returns null, not an error", () => {
      assert.strictEqual(dormantHover.result, null);
    });

    const dormantSymbols = await c.request("textDocument/documentSymbol", {
      textDocument: { uri: "file:///tmp/never-opened.PROC" },
    });
    check("documentSymbol on an unopened document returns an empty list", () => {
      assert.deepStrictEqual(dormantSymbols.result, []);
    });

    await c.stop();
  }

  // ---- diagnostics ------------------------------------------------------
  {
    const c = new Client();
    await c.request("initialize", { processId: process.pid, rootUri: null, capabilities: {} });
    c.notify("initialized", {});

    const uri = "file:///tmp/psl-proto/Sample.PROC";
    const d = await c.open(uri, SAMPLE);
    check("didOpen publishes a diagnostics notification", () => {
      assert.ok(d, "no publishDiagnostics arrived");
      assert.strictEqual(d.params.uri, uri);
    });
    check("diagnostics carry a source", () => {
      assert.ok(d.params.diagnostics.every((x) => x.source), "a diagnostic lacks source");
    });
    check("diagnostic ranges are well formed", () => {
      for (const diag of d.params.diagnostics) {
        const { start, end } = diag.range;
        for (const p of [start, end]) {
          assert.ok(Number.isInteger(p.line) && p.line >= 0, "bad line");
          assert.ok(Number.isInteger(p.character) && p.character >= 0, "bad character");
        }
        assert.ok(
          end.line > start.line || (end.line === start.line && end.character >= start.character),
          "range end precedes start"
        );
      }
    });

    // An empty document must be handled without crashing.
    const empty = await c.open("file:///tmp/psl-proto/Empty.PROC", "");
    check("empty document produces no crash diagnostics", () => {
      assert.ok(empty, "no diagnostics notification for an empty file");
      const crash = empty.params.diagnostics.filter((x) =>
        /linter error/i.test(x.message)
      );
      assert.deepStrictEqual(crash, [], "empty file produced a linter error diagnostic");
    });

    // Whitespace and comment-only input must be fine too.
    const junk = await c.open("file:///tmp/psl-proto/Junk.PROC", "   \n\t\n// just a comment\n");
    check("comment-only document does not crash the linter", () => {
      const crash = junk.params.diagnostics.filter((x) => /linter error/i.test(x.message));
      assert.deepStrictEqual(crash, []);
    });

    // Garbage that is not PSL at all.
    const garbage = await c.open(
      "file:///tmp/psl-proto/Garbage.PROC",
      "%%% not psl at all\n{{{ unbalanced\n"
    );
    const gs = await c.request("textDocument/documentSymbol", {
      textDocument: { uri: "file:///tmp/psl-proto/Garbage.PROC" },
    });
    check("documentSymbol survives unparseable input", () => {
      assert.ok(Array.isArray(gs.result), "expected an array");
    });

    // didChange with an empty contentChanges array must be a no-op, not a wipe.
    c.notify("textDocument/didChange", {
      textDocument: { uri, version: 2 },
      contentChanges: [],
    });
    const afterNoop = await c.request("textDocument/documentSymbol", { textDocument: { uri } });
    check("didChange with no changes keeps the document", () => {
      assert.ok(afterNoop.result.length >= 1, "document content was lost");
    });

    // Closing then querying must not throw.
    c.notify("textDocument/didClose", { textDocument: { uri } });
    const afterClose = await c.request("textDocument/documentSymbol", { textDocument: { uri } });
    check("querying a closed document returns an empty list", () => {
      assert.deepStrictEqual(afterClose.result, []);
    });

    await c.stop();
  }

  // ---- transport abuse --------------------------------------------------
  {
    const c = new Client();
    await c.request("initialize", { processId: process.pid, rootUri: null, capabilities: {} });
    c.notify("initialized", {});

    // A malformed JSON body must be skipped, not crash the reader loop.
    const bad = Buffer.from("{ this is not json", "utf8");
    c.raw(`Content-Length: ${bad.length}\r\n\r\n`);
    c.raw(bad);

    // A header with no Content-Length must be discarded likewise.
    c.raw("X-Nonsense: 1\r\n\r\n");

    // After all that abuse the server must still answer.
    const alive = await c.request("textDocument/completion", {
      textDocument: { uri: "file:///tmp/psl-proto/After.PROC" },
    });
    check("server survives malformed frames", () => {
      assert.ok(alive.result, "server stopped answering after junk input");
    });

    // Two JSON bodies delivered in a single write must both be read.
    const one = JSON.stringify({
      jsonrpc: "2.0",
      id: 9001,
      method: "textDocument/documentSymbol",
      params: { textDocument: { uri: "file:///tmp/psl-proto/A.PROC" } },
    });
    const two = JSON.stringify({
      jsonrpc: "2.0",
      id: 9002,
      method: "textDocument/documentSymbol",
      params: { textDocument: { uri: "file:///tmp/psl-proto/B.PROC" } },
    });
    const both = new Promise((resolve) => {
      let seen = 0;
      c.responses.set(9001, () => { if (++seen === 2) resolve(true); });
      c.responses.set(9002, () => { if (++seen === 2) resolve(true); });
    });
    c.raw(
      `Content-Length: ${Buffer.byteLength(one)}\r\n\r\n${one}` +
      `Content-Length: ${Buffer.byteLength(two)}\r\n\r\n${two}`
    );
    const bothOk = await Promise.race([both, new Promise((r) => setTimeout(() => r(false), 3000))]);
    check("two messages in one write are both processed", () => {
      assert.strictEqual(bothOk, true, "concatenated frames were not both handled");
    });

    await c.stop();
  }

  // ---- position edge cases ---------------------------------------------
  {
    const c = new Client();
    await c.request("initialize", { processId: process.pid, rootUri: null, capabilities: {} });
    c.notify("initialized", {});
    const uri = "file:///tmp/psl-proto/Pos.PROC";
    await c.open(uri, SAMPLE);

    const beyond = await c.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: 9999, character: 9999 },
    });
    check("hover far past end of file returns null", () => {
      assert.strictEqual(beyond.result, null);
    });

    const negative = await c.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: 0, character: 0 },
    });
    check("hover at file start does not throw", () => {
      assert.ok(negative.result === null || typeof negative.result === "object");
    });

    const def = await c.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: 1, character: 15 },
    });
    check("definition on a method name resolves", () => {
      assert.ok(def.result, "expected a location");
      assert.strictEqual(def.result.uri, uri);
    });

    const noDef = await c.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: 9000, character: 0 },
    });
    check("definition past end of file returns null", () => {
      assert.strictEqual(noDef.result, null);
    });

    await c.stop();
  }

  report();
})().catch((err) => {
  console.error("harness error:", err);
  process.exit(2);
});

function report() {
  let failed = 0;
  for (const [state, name, msg] of results) {
    console.log(`${state}  ${name}${msg ? `\n      ${msg}` : ""}`);
    if (state === "FAIL") failed++;
  }
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
