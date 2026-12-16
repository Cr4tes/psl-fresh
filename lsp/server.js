#!/usr/bin/env node
/*
 * PSL language server — stdio JSON-RPC (LSP 3.17 subset).
 *
 * Scope is deliberately small and honest. What this server implements is
 * everything the two MIT packages from ing-bank can support without a live
 * Profile host:
 *
 *   textDocument/publishDiagnostics   real (psl-linter)
 *   textDocument/documentSymbol       real (psl-parser AST)
 *   textDocument/hover                real, within the current file
 *   textDocument/definition           real, within the current file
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
    const m = entry.member;
    if (!containsPosition(tokenRange(m.id), pos)) continue;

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
    return { contents: { kind: "markdown", value: body.join("\n") }, range: tokenRange(m.id) };
  }
  return null;
}

function definition(uri, pos) {
  const st = docState(uri);
  if (!st || !st.parsed) return null;
  // Same-file resolution only: the token under the cursor, matched against
  // members declared in this file.
  const word = wordAt(st.text, pos);
  if (!word) return null;
  const hits = [];
  for (const entry of fileMembers(st.parsed)) {
    if (entry.member.id.value === word) hits.push(tokenRange(entry.member.id));
  }
  return hits.length ? { uri, range: hits[0] } : null;
}

function wordAt(text, pos) {
  const off = offsetAt(text, pos);
  let a = off;
  let b = off;
  const isWord = (c) => c && /[%^.$A-Za-z0-9_]/.test(c);
  while (a > 0 && isWord(text[a - 1])) a--;
  while (b < text.length && isWord(text[b])) b++;
  const w = text.slice(a, b);
  return w || null;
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
      respond(id, null);
      return;

    case "exit":
      process.exit(0);
      return;

    case "textDocument/didOpen": {
      const { uri, text, version } = params.textDocument;
      documents.set(uri, { text, version });
      publishDiagnostics(uri);
      return;
    }

    case "textDocument/didChange": {
      const { uri, version } = params.textDocument;
      // change: 1 (full) — the last content change holds the whole document.
      const changes = params.contentChanges || [];
      if (changes.length) {
        documents.set(uri, { text: changes[changes.length - 1].text, version });
        publishDiagnostics(uri);
      }
      return;
    }

    case "textDocument/didClose":
      documents.delete(params.textDocument.uri);
      return;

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

    default:
      // Unknown request -> MethodNotFound; unknown notification -> ignore.
      if (isRequest) respondError(id, -32601, `Method not found: ${method}`);
      return;
  }
}
