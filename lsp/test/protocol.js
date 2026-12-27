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
const fs = require("fs");
const os = require("os");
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
  constructor(options = {}) {
    this.buffer = Buffer.alloc(0);
    this.responses = new Map();
    this.notifications = [];
    this.nextId = 1;
    this.waiters = [];
    this.child = spawn(process.execPath, [SERVER], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(options.env || {}) },
    });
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

  // ---- label references ------------------------------------------------
  // Legacy MUMPS-style labels parse as methods (memberClass 1), so the only
  // thing standing between a user and F12 on `$$NEXT^PSLSEQ` is that the token
  // under the cursor contains a caret and a routine name.
  {
    const c = new Client();
    await c.request("initialize", { processId: process.pid, rootUri: null, capabilities: {} });
    c.notify("initialized", {});

    const LEGACY = [
      "#PACKAGE Test.Pkg",
      "public void Main()",
      '    set r = $$NEXT^PSLSEQ("ENROLL")',
      '    do STORE(1,r,"x")',
      "    quit",
      "",
      "NEXT",
      "    set x = 1",
      "    quit",
      "",
      "STORE(id,rctn,rname)",
      "    quit",
      "",
    ].join("\n");

    const uri = "file:///tmp/psl-proto/Legacy.PROC";
    await c.open(uri, LEGACY);

    const onLabel = await c.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: 2, character: 16 }, // inside NEXT of $$NEXT^PSLSEQ
    });
    check("definition on $$LABEL^ROUTINE resolves the local label", () => {
      assert.ok(onLabel.result, "expected a location");
      assert.strictEqual(onLabel.result.range.start.line, 6, "should point at the NEXT declaration");
    });

    const onRoutine = await c.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: 2, character: 20 }, // inside PSLSEQ
    });
    check("definition on the routine half resolves to nothing", () => {
      assert.strictEqual(onRoutine.result, null, "a routine is not a member of this file");
    });

    const hoverRef = await c.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: 2, character: 16 },
    });
    check("hover on a label reference shows the label's signature", () => {
      assert.ok(hoverRef.result, "expected hover content");
      assert.ok(/NEXT/.test(hoverRef.result.contents.value), hoverRef.result.contents.value);
      assert.strictEqual(hoverRef.result.range.start.character, 12, "range should cover the token");
    });

    const bare = await c.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: 3, character: 8 }, // inside STORE(...)
    });
    check("definition on a plain label call resolves", () => {
      assert.ok(bare.result, "expected a location");
      assert.strictEqual(bare.result.range.start.line, 10);
    });

    const routineOnly = await c.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: 2, character: 19 }, // just after the caret, on P
    });
    check("a bare routine name is not mistaken for a label", () => {
      assert.strictEqual(routineOnly.result, null);
    });

    await c.stop();
  }

  // ---- debounce --------------------------------------------------------
  {
    const c = new Client({ env: { PSL_FRESH_DIAGNOSTICS_DELAY: "120" } });
    await c.request("initialize", { processId: process.pid, rootUri: null, capabilities: {} });
    c.notify("initialized", {});

    const uri = "file:///tmp/psl-proto/Burst.PROC";
    await c.open(uri, SAMPLE);
    const before = c.notifications.filter((n) => n.params.uri === uri).length;

    const wait = c.nextDiagnostics(4000);
    for (let v = 2; v <= 6; v++) {
      c.notify("textDocument/didChange", {
        textDocument: { uri, version: v },
        contentChanges: [{ text: SAMPLE.replace("runASampleJob", `job${v}`) }],
      });
    }
    const first = await wait;
    check("a burst of edits publishes diagnostics", () => {
      assert.ok(first, "no diagnostics after six rapid changes");
    });

    const extra = await c.nextDiagnostics(500);
    const after = c.notifications.filter((n) => n.params.uri === uri).length;
    check("a burst of edits is coalesced into one publish", () => {
      assert.strictEqual(extra, null, "a second publish slipped through the debounce");
      assert.strictEqual(after - before, 1, `expected 1 publish, saw ${after - before}`);
    });

    await c.stop();
  }

  // ---- refresh from disk -----------------------------------------------
  // Fresh sends didOpen and no didChange (README, "Verified absent"), so the
  // only signal that the text changed is the file on disk. These tests are the
  // executable version of that claim.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "psl-watch-"));
    const file = path.join(dir, "Live.PROC");
    fs.writeFileSync(file, SAMPLE, "utf8");
    const uri = `file://${file}`;

    const c = new Client({
      env: { PSL_FRESH_WATCH_INTERVAL: "50", PSL_FRESH_DISK_DELAY: "20" },
    });
    await c.request("initialize", { processId: process.pid, rootUri: null, capabilities: {} });
    c.notify("initialized", {});
    await c.open(uri, SAMPLE);

    const opened = await c.request("$/pslFresh/status", {});
    check("opening a file starts watching it on disk", () => {
      assert.ok(opened.result, "no status result");
      assert.deepStrictEqual(opened.result.watched, [file]);
      assert.deepStrictEqual(opened.result.documents, [uri]);
    });

    const wait = c.nextDiagnostics(5000);
    fs.writeFileSync(file, SAMPLE.replace("runASampleJob", "renamedJob"), "utf8");
    const republished = await wait;
    check("a save on disk republishes diagnostics", () => {
      assert.ok(republished, "nothing was republished after the file changed on disk");
      assert.strictEqual(republished.params.uri, uri);
    });

    const symbols = await c.request("textDocument/documentSymbol", { textDocument: { uri } });
    check("the saved text replaces the stale in-memory text", () => {
      const names = (symbols.result || []).map((s) => s.name);
      assert.ok(names.includes("renamedJob"), `symbols: ${names.join(",")}`);
    });

    const quiet = c.nextDiagnostics(700);
    fs.writeFileSync(file, SAMPLE.replace("runASampleJob", "renamedJob"), "utf8");
    const echo = await quiet;
    check("rewriting identical bytes publishes nothing", () => {
      assert.strictEqual(echo, null, "a no-op touch caused a republish");
    });

    c.notify("textDocument/didClose", { textDocument: { uri } });
    const closed = await c.request("$/pslFresh/status", {});
    check("closing a document releases the file watch", () => {
      assert.deepStrictEqual(closed.result.watched, [], "the poller was left running");
      assert.deepStrictEqual(closed.result.documents, []);
    });

    const afterClose = c.nextDiagnostics(700);
    fs.writeFileSync(file, SAMPLE.replace("runASampleJob", "thirdJob"), "utf8");
    const ghost = await afterClose;
    check("a closed document ignores file changes", () => {
      assert.strictEqual(ghost, null, "a closed document still published");
    });

    await c.stop();
    fs.rmSync(dir, { recursive: true, force: true });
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
