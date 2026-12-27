#!/usr/bin/env node
/*
 * PSL language server — stdio JSON-RPC (LSP 3.17 subset).
 *
 * Scope is deliberately small and honest. What this server implements is
 * everything the two MIT packages from ing-bank can support without a live
 * Profile host:
 *
 *   textDocument/publishDiagnostics   real (psl-linter); debounced on
 *                                     didChange, and re-read from disk on
 *                                     save because Fresh sends no didChange
 *   textDocument/documentSymbol       real (psl-parser AST)
 *   textDocument/hover                real, within the current file, and also
 *                                     on legacy label references
 *   textDocument/definition           real, within the current file, and also
 *                                     on legacy label references
 *   textDocument/completion           real, syntactic (keywords, types,
 *                                     $functions, members of the file)
 *   textDocument/signatureHelp        real, for methods in the current file
 *
 * Not implemented, because it would be invented rather than derived:
 *   - cross-file references / workspace symbols (needs the host's element
 *     index or a full workspace scan we cannot perform under MRPC121)
 *   - semantic rename (the parser gives no reference graph)
 *   - formatting (no PSL formatter exists in the reference implementation)
 *
 * This file must not be treated as authoritative: the reference behaviour is
 * the VSCode extension, which computes language features differently.
 */
"use strict";

const fs = require("fs");

const { parseText } = require("@profile-psl/psl-parser");
const { getDiagnostics } = require("@profile-psl/psl-linter/activate.js");
const { ProfileComponent } = require("@profile-psl/psl-linter/api.js");

// ── transport ───────────────────────────────────────────────────────────────

let buffer = Buffer.alloc(0);
const documents = new Map(); // uri -> { text, version }

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function respondError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const sep = buffer.indexOf("\r\n\r\n");
    if (sep < 0) return;
    const header = buffer.subarray(0, sep).toString("ascii");
    const m = /Content-Length:\s*(\d+)/i.exec(header);
    if (!m) {
      // Unparseable header; drop it rather than wedging the loop.
      buffer = buffer.subarray(sep + 4);
      continue;
    }
    const len = parseInt(m[1], 10);
    const start = sep + 4;
    if (buffer.length < start + len) return; // wait for more bytes
    const body = buffer.subarray(start, start + len).toString("utf8");
    buffer = buffer.subarray(start + len);
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      continue;
    }
    handle(msg);
  }
});

// ── position helpers ────────────────────────────────────────────────────────

function lineOffsets(text) {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

function offsetAt(text, pos) {
  const offs = lineOffsets(text);
  const line = Math.min(pos.line, offs.length - 1);
  const base = offs[line];
  const next = line + 1 < offs.length ? offs[line + 1] : text.length;
  return Math.min(base + pos.character, next);
}

function positionAt(text, offset) {
  const offs = lineOffsets(text);
  let lo = 0;
  let hi = offs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offs[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, character: offset - offs[lo] };
}

function toLspRange(start, end) {
  return { start: start, end: end };
}

/** Range covering a parser Token using its start position + value length. */
function tokenRange(tok) {
  const { position, value } = tok;
  return {
    start: { line: position.line, character: position.character },
    end: { line: position.line, character: position.character + (value ? value.length : 0) },
  };
}

function containsPosition(range, pos) {
  if (pos.line < range.start.line || pos.line > range.end.line) return false;
  if (pos.line === range.start.line && pos.character < range.start.character) return false;
  if (pos.line === range.end.line && pos.character > range.end.character) return false;
  return true;
}

// ── feature constants ───────────────────────────────────────────────────────

const KEYWORDS = [
  "if", "else", "for", "while", "do", "quit", "job", "catch", "return",
  "throw", "set", "kill", "lock", "unlock", "halt", "hang", "close", "open",
  "read", "use", "write", "type", "new",
];

const MODIFIERS = ["public", "private", "protected", "static", "final", "literal", "readonly"];

const LANG_TYPES = [
  "void", "Boolean", "ByteString", "Class", "Column", "Date", "Db", "DbSet",
  "Error", "Host", "Integer", "IO", "List", "Number", "Object", "Primitive",
  "PSL", "Reference", "ResultSet", "Row", "RowSet", "Runtime", "String", "Time",
];

const SYSTEM_KEYWORDS = [
  "%ModuleName", "%ProcessID", "%UserDirectory", "%UserName", "%CurrentDate",
  "%CurrentTime", "%BatchExit", "%BatchRestart", "%CompanyName",
  "%EffectiveDate", "%Identifier", "%ProcessMode", "%SessionID",
  "%SystemCurrency", "%SystemDate", "%UserClass", "%UserID", "%UserStation",
];

const DIRECTIVES = [
  "#PACKAGE", "#CLASSDEF", "#PROPERTYDEF", "#OPTIMIZE", "#OPTION", "#WARN",
  "#INFO", "#ACCEPT", "#BYPASS", "#ELSE", "#END", "#ENDBYPASS", "#ENDIF",
  "#IF", "#ELSEIF",
];

/** Document state: text plus the last good parse, or null if parse threw. */
function docState(uri) {
  const doc = documents.get(uri);
  if (!doc) return null;
  let parsed = null;
  try {
    parsed = parseText(doc.text);
  } catch {
    parsed = null;
  }
  return { ...doc, parsed };
}

// ── change handling ─────────────────────────────────────────────────────────

/*
 * There are two kinds of "the document changed", and we can only rely on one.
 *
 * 1. textDocument/didChange — correct per the protocol. The debounce below
 *    stops a fast typist from running the full parse plus every lint rule on
 *    each keystroke; on a large file that is the difference between snappy and
 *    sluggish.
 *
 * 2. The file on disk. Fresh 0.5.11 sends didOpen and then no didChange at all
 *    (see README, "Verified absent"), so relying on (1) alone leaves
 *    diagnostics frozen on the text the file had when it was opened. That is
 *    the stale-error symptom users report as "I have to restart psl-lsp".
 *    Watching the file we were handed closes that gap on save, without
 *    depending on host behaviour we cannot control.
 */

function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const DIAGNOSTICS_DELAY_MS = envMs("PSL_FRESH_DIAGNOSTICS_DELAY", 200);
const WATCH_INTERVAL_MS = envMs("PSL_FRESH_WATCH_INTERVAL", 400);
const DISK_READ_DELAY_MS = envMs("PSL_FRESH_DISK_DELAY", 150);

const diagTimers = new Map(); // uri -> pending publish
const diskTimers = new Map(); // uri -> pending read from disk
const watched = new Map(); // uri -> path being polled

function fsPathOf(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
  try {
    return decodeURIComponent(uri.slice(7));
  } catch {
    return uri.slice(7);
  }
}

function cancelPublish(uri) {
  const t = diagTimers.get(uri);
  if (t) {
    clearTimeout(t);
    diagTimers.delete(uri);
  }
  const d = diskTimers.get(uri);
  if (d) {
    clearTimeout(d);
    diskTimers.delete(uri);
  }
}

function schedulePublish(uri) {
  const pending = diagTimers.get(uri);
  if (pending) clearTimeout(pending);
  if (DIAGNOSTICS_DELAY_MS === 0) {
    diagTimers.delete(uri);
    publishDiagnostics(uri);
    return;
  }
  diagTimers.set(
    uri,
    setTimeout(() => {
      diagTimers.delete(uri);
      publishDiagnostics(uri);
    }, DIAGNOSTICS_DELAY_MS)
  );
}

function startWatch(uri) {
  const fsPath = fsPathOf(uri);
  if (!fsPath || watched.has(uri)) return;
  try {
    // Polling stat rather than fs.watch: editors save by rename-and-replace,
    // which silently kills an inode watch, and watchFile also tolerates a file
    // that does not exist yet (the protocol tests open exactly that case).
    fs.watchFile(fsPath, { interval: WATCH_INTERVAL_MS }, () => scheduleDiskRead(uri));
    watched.set(uri, fsPath);
  } catch {
    // Watching is an extra; failing to watch must not take the server down.
  }
}

function stopWatch(uri) {
  const fsPath = watched.get(uri);
  if (!fsPath) return;
  fs.unwatchFile(fsPath);
  watched.delete(uri);
}

function scheduleDiskRead(uri) {
  const pending = diskTimers.get(uri);
  if (pending) clearTimeout(pending);
  diskTimers.set(
    uri,
    setTimeout(() => {
      diskTimers.delete(uri);
      readFromDisk(uri);
    }, DISK_READ_DELAY_MS)
  );
}

function readFromDisk(uri) {
  const doc = documents.get(uri);
  const fsPath = watched.get(uri);
  if (!doc || !fsPath) return;
  let text;
  try {
    text = fs.readFileSync(fsPath, "utf8");
  } catch {
    return; // deleted, or a read that lost the race with the writer
  }
  // Identical bytes mean our own echo — a touch with unchanged content must
  // not spend a parse.
  if (text === doc.text) return;
  documents.set(uri, { text, version: (doc.version || 0) + 1 });
  schedulePublish(uri);
}

function stopAllTimers() {
  for (const t of diagTimers.values()) clearTimeout(t);
  for (const t of diskTimers.values()) clearTimeout(t);
  diagTimers.clear();
  diskTimers.clear();
  for (const p of watched.values()) fs.unwatchFile(p);
  watched.clear();
}

/** Every named member declared in the file, regardless of memberClass. */
function fileMembers(parsed) {
  if (!parsed) return [];
  const out = [];
  for (const m of parsed.methods || []) if (m.id) out.push({ kind: "Method", member: m });
  for (const p of parsed.properties || []) if (p.id) out.push({ kind: "Property", member: p });
  return out;
}

// ── feature handlers ────────────────────────────────────────────────────────

function publishDiagnostics(uri) {
  const st = docState(uri);
  if (!st) return;
  let diagnostics = [];
  if (st.parsed) {
    try {
      const fsPath = uri.startsWith("file://") ? decodeURIComponent(uri.slice(7)) : uri;
      const pc = new ProfileComponent(fsPath, st.text);
      diagnostics = getDiagnostics(pc, st.parsed, false).map((d) => ({
        range: d.range,
        severity: typeof d.severity === "number" ? d.severity : 1,
        source: d.source || "psl",
        message: d.message,
        ...(d.ruleName ? { code: d.ruleName } : {}),
      }));
    } catch (err) {
      // A linter crash must not silently look like "no problems".
      diagnostics = [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          severity: 1,
          source: "psl",
          message: `PSL linter error: ${err && err.message ? err.message : String(err)}`,
        },
      ];
    }
  }
  notify("textDocument/publishDiagnostics", { uri, diagnostics });
}

function documentSymbol(uri) {
  const st = docState(uri);
  if (!st || !st.parsed) return [];
  const out = [];
  for (const entry of fileMembers(st.parsed)) {
    const m = entry.member;
    const start = m.id.position;
    const endLine = Number.isInteger(m.endLine) && m.endLine >= start.line ? m.endLine : start.line;
    const range = {
      start: { line: start.line, character: 0 },
      end: { line: endLine, character: 0 },
    };
    out.push({
      name: m.id.value,
      kind: entry.kind === "Method" ? 6 /* Method */ : 7 /* Property */,
      range,
      selectionRange: tokenRange(m.id),
      detail: (m.types || []).map((t) => t.value).join(" "),
    });
  }
  return out;
}

function hover(uri, pos) {
  const st = docState(uri);
  if (!st || !st.parsed) return null;
  for (const entry of fileMembers(st.parsed)) {
    if (containsPosition(tokenRange(entry.member.id), pos)) return memberMarkdown(entry, tokenRange(entry.member.id));
  }
  // The cursor can also sit on a *reference*. Answer with the declaration's
  // signature, but keep the highlighted range on the token actually hovered.
  const info = wordInfoAt(st.text, pos);
  for (const name of labelTargets(info)) {
    const hit = fileMembers(st.parsed).find((e) => e.member.id.value === name);
    if (hit) return memberMarkdown(hit, info.range);
  }
  return null;
}

function memberMarkdown(entry, range) {
  const m = entry.member;
  const mods = (m.modifiers || []).map((t) => t.value).join(" ");
  const type = (m.types || []).map((t) => t.value).join(" ");
  let sig = [mods, type, m.id.value].filter(Boolean).join(" ");
  if (entry.kind === "Method") {
    const params = (m.parameters || []).map((p) => {
      const flags = [p.req ? "req" : null, p.ret ? "ret" : null, p.literal ? "literal" : null]
        .filter(Boolean)
        .join(" ");
      const ptype = (p.types || []).map((t) => t.value).join(" ");
      return [flags, ptype, p.id ? p.id.value : ""].filter(Boolean).join(" ");
    });
    sig += `(${params.join(", ")})`;
  }
  const body = ["```psl", sig, "```"];
  if (m.documentation) body.push("", m.documentation.trim());
  return { contents: { kind: "markdown", value: body.join("\n") }, range };
}

function definition(uri, pos) {
  const st = docState(uri);
  if (!st || !st.parsed) return null;
  // Same-file resolution only: the token under the cursor, matched against
  // members declared in this file — including legacy labels, which the parser
  // returns as methods of memberClass 1.
  const info = wordInfoAt(st.text, pos);
  for (const name of labelTargets(info)) {
    const hit = fileMembers(st.parsed).find((e) => e.member.id.value === name);
    if (hit) return { uri, range: tokenRange(hit.member.id) };
  }
  return null;
}

/*
 * A PSL reference can be a plain member (`STORE(...)`), a label call with the
 * enclosing routine appended (`NEXT^PSLSEQ`), or a function call
 * (`$$NEXT^PSLSEQ`). Only the label — the part before `^` — can name something
 * in this file: the routine after it is a different program and the parser
 * builds no cross-file index. So a caret positioning the cursor anywhere from
 * the routine name onward resolves to nothing, rather than silently jumping to
 * an unrelated local label of the same spelling.
 */
function labelTargets(info) {
  if (!info) return [];
  const { word, offsetInWord } = info;
  const caret = word.indexOf("^");
  if (caret >= 0 && offsetInWord > caret) return [];
  const out = [word];
  if (caret > 0) {
    const label = word.slice(0, caret).replace(/^\$+/, "");
    if (label && label !== word) out.push(label);
  }
  return out;
}

function wordInfoAt(text, pos) {
  const off = offsetAt(text, pos);
  let a = off;
  let b = off;
  const isWord = (c) => c && /[%^.$A-Za-z0-9_]/.test(c);
  while (a > 0 && isWord(text[a - 1])) a--;
  while (b < text.length && isWord(text[b])) b++;
  const word = text.slice(a, b);
  if (!word) return null;
  return {
    word,
    offsetInWord: off - a,
    range: { start: positionAt(text, a), end: positionAt(text, b) },
  };
}

function completion(uri) {
  const st = docState(uri);
  const items = [];
  const push = (label, kind, detail) =>
    items.push({ label, kind, ...(detail ? { detail } : {}) });

  for (const k of KEYWORDS) push(k, 14 /* Keyword */);
  for (const m of MODIFIERS) push(m, 14);
  for (const t of LANG_TYPES) push(t, 7 /* Class */);
  for (const s of SYSTEM_KEYWORDS) push(s, 6 /* Variable */);
  for (const d of DIRECTIVES) push(d, 14);

  if (st && st.parsed) {
    for (const entry of fileMembers(st.parsed)) {
      push(entry.member.id.value, entry.kind === "Method" ? 2 /* Method */ : 10 /* Property */);
    }
  }
  return { isIncomplete: false, items };
}

function signatureHelp(uri, pos) {
  const st = docState(uri);
  if (!st || !st.parsed) return null;
  const text = st.text;
  const off = offsetAt(text, pos);

  // Walk back to the unmatched '(' and read the callee before it.
  let depth = 0;
  let i = off - 1;
  for (; i >= 0; i--) {
    const c = text[i];
    if (c === ")") depth++;
    else if (c === "(") {
      if (depth === 0) break;
      depth--;
    } else if (c === "\n" && depth === 0) {
      // allow a newline inside a call; stop only at an obvious statement end
      continue;
    }
  }
  if (i < 0) return null;

  let j = i - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  let k = j;
  while (k >= 0 && /[A-Za-z0-9_$.^%]/.test(text[k])) k--;
  const callee = text.slice(k + 1, j + 1);
  if (!callee) return null;

  const entry = fileMembers(st.parsed).find((e) => e.member.id.value === callee);
  if (!entry || entry.kind !== "Method") return null;

  const params = (entry.member.parameters || []).map((p) => {
    const ptype = (p.types || []).map((t) => t.value).join(" ");
    const name = p.id ? p.id.value : "";
    return `${p.type ? "" : ""}${ptype} ${name}`.trim();
  });

  const active = activeParameterIndex(text, i + 1, off);
  return {
    signatures: [
      {
        label: `${callee}(${params.join(", ")})`,
        parameters: params.map((label) => ({ label })),
      },
    ],
    activeSignature: 0,
    activeParameter: Math.min(active, Math.max(0, params.length - 1)),
  };
}

function activeParameterIndex(text, from, to) {
  let depth = 0;
  let idx = 0;
  for (let i = from; i < to; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) idx++;
  }
  return idx;
}

// ── dispatch ────────────────────────────────────────────────────────────────

function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;

  switch (method) {
    case "initialize":
      respond(id, {
        capabilities: {
          textDocumentSync: { openClose: true, change: 1 /* full */ },
          documentSymbolProvider: true,
          hoverProvider: true,
          definitionProvider: true,
          completionProvider: { triggerCharacters: [".", "$", "%", "#"] },
          signatureHelpProvider: { triggerCharacters: ["("] },
        },
        serverInfo: { name: "psl-language-server", version: "0.1.0" },
      });
      return;

    case "initialized":
      return;

    case "shutdown":
      stopAllTimers();
      respond(id, null);
      return;

    case "exit":
      stopAllTimers();
      process.exit(0);
      return;

    case "textDocument/didOpen": {
      const { uri, text, version } = params.textDocument;
      documents.set(uri, { text, version });
      startWatch(uri);
      // Opening a file should show its problems immediately, not after a
      // debounce: there is nothing to coalesce yet.
      cancelPublish(uri);
      publishDiagnostics(uri);
      return;
    }

    case "textDocument/didChange": {
      const { uri, version } = params.textDocument;
      // change: 1 (full) — the last content change holds the whole document.
      const changes = params.contentChanges || [];
      if (changes.length) {
        documents.set(uri, { text: changes[changes.length - 1].text, version });
        schedulePublish(uri);
      }
      return;
    }

    case "textDocument/didClose": {
      const uri = params.textDocument.uri;
      documents.delete(uri);
      cancelPublish(uri);
      stopWatch(uri);
      return;
    }

    case "textDocument/documentSymbol":
      if (isRequest) respond(id, documentSymbol(params.textDocument.uri));
      return;

    case "textDocument/hover":
      if (isRequest) respond(id, hover(params.textDocument.uri, params.position));
      return;

    case "textDocument/definition":
      if (isRequest) respond(id, definition(params.textDocument.uri, params.position));
      return;

    case "textDocument/completion":
      if (isRequest) respond(id, completion(params.textDocument.uri));
      return;

    case "textDocument/signatureHelp":
      if (isRequest) respond(id, signatureHelp(params.textDocument.uri, params.position));
      return;

    // Support and test hook, not a language feature: it makes resource
    // lifetime observable (which files are being polled, what is queued)
    // instead of something a test has to assume. The client already sent us
    // every path it returns.
    case "$/pslFresh/status": {
      respond(id, {
        documents: [...documents.keys()],
        watched: [...watched.values()],
        pendingPublishes: diagTimers.size,
      });
      return;
    }

    default:
      // Unknown request -> MethodNotFound; unknown notification -> ignore.
      if (isRequest) respondError(id, -32601, `Method not found: ${method}`);
      return;
  }
}
