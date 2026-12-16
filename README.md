# PSL for Fresh

Profile Scripting Language (PSL) support for the [Fresh](https://getfresh.dev/)
editor — ING's core-banking language (MUMPS/GT.M lineage).

Also ships a **MUMPS** grammar (`packages/mumps/`) for plain `.m` routines. The
two are independent packs: PSL is a language *built on* MUMPS, but the syntax is
completely different, so they do not share a grammar. See
[MUMPS support](#mumps-support).

This is Phase 1 + Phase 2 of a port plan originally written for Zed, re-graded
for Fresh's plugin model. The reference implementation is
[ing-bank/vscode-psl](https://github.com/ing-bank/vscode-psl) (MIT); the grammar
here is a port of that extension's TextMate grammar.

Host commands (send / compile / run / refresh / get over MRPC121) are **not** in
this repo. They live in the sibling project `psl-zed` (`psl.sh`,
`python/psl_cli.py`, `psl-cli.mjs`) and are deliberately not duplicated. See
[Host commands](#host-commands) for why this package does not consume them yet.

**Tested against Fresh v0.5.11 (commit `d2b060a`) on Fedora/Wayland.**

---

## What's here

```
packages/psl/package.json               language pack manifest
packages/psl/grammars/psl.sublime-syntax hand-converted PSL grammar, 34 contexts
packages/psl/grammars/LICENSE           MIT attribution to ing-bank/vscode-psl
packages/mumps/package.json             MUMPS language pack manifest
packages/mumps/grammars/mumps.sublime-syntax  hand-written MUMPS grammar
lsp/server.js                           PSL language server (stdio JSON-RPC)
lsp/package.json                        the two @profile-psl packages it needs
lsp/scripts/fix-linter-esm.js           postinstall repair for those packages
lsp/test/smoke.js                       end-to-end LSP test over a real pipe
lsp/validate-manifest.js                validates package.json against Fresh's schema
```

### One package, nine extensions

Fresh's syntect loader keys a grammar by the `name:` / `scope:` **inside** the
`.sublime-syntax` file, not by the package id. Seven separate per-language
packages all shipping the same grammar collapsed into a single grammar row with
their extensions merged. The correct design is therefore **one**
`type: "language"` package carrying every extension:

| Extensions | Grammar | Meaning |
|---|---|---|
| `.PROC` `.PSL` `.psl` | `psl.sublime-syntax` | PSL source |
| `.BATCH` | `psl.sublime-syntax` | batch routine |
| `.TRIG` | `psl.sublime-syntax` | trigger |
| `.TBL` | `psl.sublime-syntax` | table definition |
| `.COL` | `psl.sublime-syntax` | column definition |
| `.DAT` | — | data file |
| `.serial` | — | serial data |

`.DAT` and `.serial` are data files, not PSL source, but Fresh applies one
`language` block to the whole package, so they share the PSL comment/tab
settings.

---

## MUMPS support

`packages/mumps/` is a **separate** `type: "language"` pack. PSL is built on
MUMPS, but the syntax is entirely different — `;` comments instead of `//`,
`LABEL` lines in column 1 instead of `{}` blocks, `^GLOBAL` refs, `$HOROLOG` and
friends, and bare commands (`SET`/`WRITE`/`DO`/`QUIT`) rather than method
declarations. Reusing the PSL grammar here would highlight every line wrongly,
not merely incompletely.

| Extension | Meaning |
|---|---|
| `.m` | MUMPS routine (the common case) |
| `.mac` | macro routine (GT.M convention) |
| `.int` | intermediate/compiled routine |
| `.mumps` | explicit MUMPS source |

### What the grammar scopes

Verified in the editor, not assumed:

- Commands, case-insensitive: `SET WRITE DO QUIT NEW FOR KILL IF ELSE GOTO
  HALT HANG JOB LOCK MERGE OPEN CLOSE READ USE VIEW XECUTE TSTART TCOMMIT
  TROLLBACK BREAK`
- Intrinsic functions: `$ASCII $CHAR $DATA $EXTRACT $FIND $FNUMBER $GET
  $INCREMENT $JUSTIFY $LENGTH $NAME $NEXT $ORDER $PIECE $QLENGTH $QSUBSCRIPT
  $QUERY $RANDOM $REVERSE $SELECT $STACK $TRANSLATE $VIEW`
- Special variables: `$HOROLOG $JOB $TLEVEL $TEST $TEXT $X $Y`, plus `$Z*` and
  `$A`–`$F`
- Globals: `^NAME`, wherever they appear
- Strings with `""` escapes, numbers, and WRITE format controls (`!`, `#`)
- Labels in column 1

Deliberately left as plain text (never mis-scoped): postconditionals
(`SET:x=1`), naked `^(1,2)` subscripts, and indirection (`@`).

### `.m` collides with Objective-C — this needs a config override

Fresh ships **Objective-C** for `.m` as a built-in grammar, and a built-in
**silently beats a language pack**. With no override, a `.m` file opens as
`Objective-C++` with no MUMPS highlighting at all — the grammar loads, it just
loses the filename. The pattern must be pinned in config:

```json
"languages": {
  "MUMPS": { "extensions": ["m", "mac", "int", "mumps"], "grammar": "MUMPS" }
}
```

The `grammar` value is the grammar's `name:` field, **not** the package id.

> ⚠️ **This is machine-wide.** Every `.m` file — including real Objective-C —
> now opens as MUMPS. Override per-file with `Ctrl+P` → *Set Language*, or drop
> `m` from the list and keep only `.mac` / `.int` / `.mumps` if ObjC matters on
> the same machine.

---

## Install

### 1. Package type must be `"language"`, not `"bundle"`

This is the single most important finding, and it cost most of the debugging
time. Fresh v0.5.11's loader **silently ignores** a package whose manifest says
`"type": "bundle"` even though the schema's `PackageType` enum includes it.
A minimal probe package registered from neither `plugins/packages/` nor
`languages/packages/` and the grammar count never moved. Changing only the type
to `"language"` made it register immediately.

```sh
python3 /tmp/install-consolidated.py   # or copy by hand, see below
```

Install location is **`~/.config/fresh/languages/packages/<name>/`**. Both packs
are independent and installed the same way:

```
~/.config/fresh/languages/packages/psl/
├── package.json
└── grammars/
    ├── psl.sublime-syntax
    └── LICENSE

~/.config/fresh/languages/packages/mumps/
├── package.json
└── grammars/
    └── mumps.sublime-syntax
```

Verify they registered:

```sh
fresh --cmd grammar list        # expect "Profile Scripting Language" AND "MUMPS"
```

Each pack adds one grammar: 147 → 148 (psl), 148 → 149 (mumps). Server log line
on startup:

```
Loaded language pack grammar 'psl' from ".../psl/grammars/psl.sublime-syntax"
  (scope: source.psl, extensions: ["PROC","PSL","psl","BATCH","TRIG","TBL","COL","DAT",...])
```

### 2. Install the language server's dependencies

```sh
cd lsp
npm install
```

The `postinstall` hook runs `scripts/fix-linter-esm.js` automatically.
**This step is mandatory** — see [Known upstream defects](#known-upstream-defects).

### 3. Register the language server — key it by the *language name*

Fresh keys `lsp` config by the **detected language name**, not the package id,
and the detected name is the lowercased grammar `name:` field. With only an
`lsp.psl` entry the log said:

```
Detected language: profile scripting language for file: .../sample.PROC
Attempting to spawn LSP client for language: profile scripting language
No LSP server configured for language: profile scripting language
```

So the key must be `"profile scripting language"`:

```json
{
  "lsp": {
    "profile scripting language": [
      {
        "command": "node",
        "args": ["/absolute/path/to/psl-fresh/lsp/server.js", "--stdio"],
        "enabled": true,
        "name": "psl-lsp",
        "auto_start": true,
        "root_markers": []
      }
    ]
  }
}
```

Config lives at `~/.config/fresh/config.json`. Note `snake_case` keys
(`auto_start`, `root_markers`) — not the camelCase used in Fresh's *package*
schema. A full editor restart is required to pick up `lsp` changes.

---

## Status: verified vs. stubbed vs. unverified

"Verified" means the behaviour was observed in a running Fresh v0.5.11 session
or over a real LSP pipe on this machine.

### Verified in the Fresh editor

| Item | Evidence |
|---|---|
| Package registers as a language pack | `fresh --cmd grammar list` → 148 grammars, PSL row present |
| Grammar loads with all 9 extensions | server log `Loaded language pack grammar 'psl' ...` |
| Files are detected as PSL | status bar shows `Profile Scripting Language`; log `Detected language: profile scripting language` |
| Language server spawns | `pgrep -af 'psl-fresh/lsp/server.js'` → `node .../server.js --stdio` |
| LSP handshake completes | log: `Spawning LSP server 'psl-lsp'`, `LSP initialize result`, `Async LSP server initialized successfully` |
| **Diagnostics publish and render** | log: `Processing 4 push diagnostics from 'psl-lsp'` → `Applied 4 diagnostics to buffer BufferId(1)`; status bar reads `E:1 W:3` |
| **Diagnostics panel shows real messages** | `Diagnostics (Current File)` lists `[E] 12:13 Label "Main" does not start with lowercase.` plus three `[W]` doc/separator/spacing warnings |
| **Document symbols work via the editor** | `LSP` → *Go to LSP Symbol* returned `[method] Main  public void Main()`; log: `method=textDocument/documentSymbol` |
| Folding works | `▾` fold markers on block comments and braces, from the grammar's rules |
| **MUMPS grammar detects and highlights `.m`** | with the config override, `/tmp/mumps-test.m` opened as `MUMPS`; `SET`/`WRITE`/`DO`/`QUIT`/`NEW`/`FOR`/`KILL` scoped as commands, `^TMP`/`^STRUTIL` as globals, `$HOROLOG` as intrinsic, strings and `!` format controls correct, `;` comments correct |
| **MUMPS highlights `.mac` / `.int` without any override** | `/tmp/mumps-test.mac` opened as `MUMPS` from the pack alone — only `.m` needs the pin |

### Verified absent — diagnostics do not refresh while editing

This is the one behaviour that does **not** work, and it is upstream. Fresh
sends `textDocument/didOpen` and then nothing, so the server's diagnostics stay
frozen on the text the file had when it was opened. Renaming `Main` → `main`
in the buffer leaves the old error showing until the LSP server restarts.

Proved by capturing the server's actual stdin during a live interactive edit:

```
textDocument/didOpen      1
textDocument/didChange    0
```

The cause is [sinelaw/fresh#4002](https://github.com/sinelaw/fresh/issues/4002):
the language table used for change notifications is built from
`GrammarRegistry::defaults_only()` plus config `languages`, so language-pack
languages are treated as plain text and never get edits forwarded.

**The workaround in that issue does not work here.** It says to declare the
extension in config `languages`; that entry *is* present and Fresh *does* load
it, yet `didChange` still never arrives. The likely reason is that
`fresh <file>` runs in `--simple` mode (one process, no workspace server) and
`languages` feeds the workspace server, which is not running. Treat the
workaround as unproven on this build: **restart the server to refresh
diagnostics.**

The server itself is correct — driven over a raw pipe it republishes on
`didChange` (2 diagnostics → 1 after renaming the label). The gap is entirely
on the host side.

### Verified over a raw LSP pipe (not yet exercised through the UI)

| Item | Result |
|---|---|
| `textDocument/hover` on a declared member | returns ` ```psl\npublic void Main()\n``` ` with correct range |
| `textDocument/documentSymbol` | `[{name:"Main", kind:6, detail:"void", ...}]` |
| `textDocument/completion` | keyword list (`if`, `else`, `for`, `set`, `quit`, …) |
| `textDocument/definition` | resolves `Main` to its declaration range |
| `textDocument/signatureHelp` | advertised, `(` trigger char |
| Grammar structure — 34 contexts, 67 `include`s resolve | `validate_grammar.py` → `OK` |
| Manifest matches Fresh's published schema | `ajv` → `VALID` |
| Dependency repair works from a clean tree | `npm install` → 19 + 10 specifiers fixed |

```sh
cd lsp
npm install
node test/smoke.js     # 12/12 checks passed
```

### Stubbed / absent

- **Snippets.** Fresh has no snippet mechanism this API can reach —
  `insertAtCursor` is plain text with no tabstops. The VSCode extension's
  `snippets/*.json` exist but cannot be ported meaningfully, so they were not.
- **Host commands** (send / compile / run / refresh / test-compile / get).
  Fresh's process API is `spawnProcess` (deprecated), `spawnBackgroundProcess`,
  and `runOnTarget`/`machine.run` — all in a section the docs still mark
  unfinished. The `psl-zed` CLI needs no changes to be called as
  `node psl-cli.mjs send --file <f>`; wiring it up is the obvious next step.
- **Cross-file features.** No workspace references, workspace symbols, or
  semantic rename. The parser builds no reference graph.
- **Formatting / range formatting.** No PSL formatter exists in the reference
  implementation, so there was nothing to derive one from.
- **Lint config file support.** The server always runs the linter's default
  ruleset (`getDiagnostics(..., false)`).

### Known limitations of the linter itself

The bundled `@profile-psl/psl-linter` is a **style/docnostic** rule set, not a
semantic checker. Its enabled rules are `MethodDocumentation`,
`MethodSeparator`, `MethodParametersOnNewLine`, `RuntimeStart`,
`MultiLineDeclare`, `TwoEmptyLines`, `PropertyIsDummy`,
`PropertyIsDuplicate`, plus member/declaration/parameter rules such as
`MemberCamelCase`.

Concretely: it does **not** flag references to undeclared routines. A file
containing `DO Undeclared^MissingRoutine(localVar)` produced an empty
diagnostics array, and so did six other deliberately malformed samples. This is
upstream behaviour, not a defect in this package — do not file empty
diagnostics against the integration.

Real PSL files are C-like (`component ^Name`, `public void Main() { ... }`,
`/* DOC ... ENDDOC */`, `type String x = "y"`). The MUMPS-flavoured
`PROCESS ^X` / indented-dot-block samples copied from the grammar's test corpus
do **not** parse into members, so they yield no diagnostics either.

### Unverified

- **Token-level highlight correctness.** The grammar's rules are clearly
  active (fold markers come from them), but coloured spans were not compared
  against the VSCode reference by eye. Syntect mis-highlights silently rather
  than erroring, so this wants a human looking at a real file.
- **Hover / definition / completion through the editor UI.** All four returned
  correct data over a raw LSP pipe; only documentSymbol was driven from the UI.
  A hover attempt in the TUI returned `No hover information available` because
  the cursor was not on a member token — the request itself was correct
  (`Hover request: ... line=1, byte_col=12`), the server's answer was `null`.
- **Behaviour on a real Profile workspace.** Diagnostics were exercised against
  synthetic files. Rule severity/frequency on genuine ING code — and anything
  needing the host element index — is unknown.
- **Whether diagnostics update on edit.** *Answered: they do not.* Fresh sends
  `didOpen` but never `didChange`, so diagnostics are frozen at open time until
  the server restarts. Measured directly off the server's stdin (`didChange: 0`)
  and traced to [sinelaw/fresh#4002](https://github.com/sinelaw/fresh/issues/4002).
  See [Verified absent](#verified-absent--diagnostics-do-not-refresh-while-editing).

---

## Debugging notes

- Fresh logs to `~/.local/state/fresh/logs/fresh-server-<pid>.log`. The LSP
  server's own stderr goes to `logs/lsp/<language name>-<pid>.log`.
- `fresh --cmd script run` refuses with
  `no capability token: script evaluation is not authorized`; `script check`
  returns `ok`. `fresh --cmd daemon new <dir>` needs a writable directory (it
  tries to bind `<dir>.data.sock`, so `/tmp` fails) and a pty.
- `fresh help plugin` and other interactive commands fail without a TTY
  (`Failed to open /dev/tty`). Use `--cmd` subcommands.
- A wrong `Host` header is rejected by the gateway; unrelated, but it is why
  loopback `curl` checks can 403.

---

## Known upstream defects

### Fresh: language-pack languages get no `didChange` (#4002)

Detailed under [Verified absent](#verified-absent--diagnostics-do-not-refresh-while-editing).
Short version: diagnostics do not update while you type or save, the documented
config workaround did not take on this build, and restarting the server is the
only reliable refresh. Nothing in this repo can fix it.

### Fresh: a built-in grammar beats a language pack for the same extension

`.m` is claimed by built-in Objective-C. The pack's grammar loads and appears in
`grammar list`, but the file still opens as Objective-C until config `languages`
pins it. Silent — the server log never mentions the collision, so the only
symptom is a wrong language in the status bar. See [MUMPS support](#mumps-support).

### npm: `@profile-psl/*` ship broken ESM specifiers

`@profile-psl/psl-linter@2.1.0` and `@profile-psl/psl-parser@0.1.0` both ship
ESM modules with extensionless relative imports (`from "./api"`). Node's ESM
resolver requires the extension, so importing either package throws
`ERR_MODULE_NOT_FOUND`. The flag that used to mask this,
`--experimental-specifier-resolution=node`, has been removed from Node, so on
current Node both packages are unusable exactly as published.

`lsp/scripts/fix-linter-esm.js` rewrites those specifiers to add `.js`. It only
touches relative imports that resolve to a real sibling `.js` file, so it is a
no-op on a fixed build. Observed on install: 19 specifiers across 9 linter
files, plus 10 across 4 parser files. If you upgrade the packages and the
server fails to start, re-run it:

```sh
node lsp/scripts/fix-linter-esm.js
```

---

## Host commands

The existing `psl-zed` project already implements the MRPC121 client:

- `/var/home/rcraita/.openclaw/workspace/projects/psl-zed/psl.sh`
- `/var/home/rcraita/.openclaw/workspace/projects/psl-zed/python/psl_cli.py`
- `/var/home/rcraita/.openclaw/workspace/projects/psl-zed/psl-cli.mjs`

It is a working, dependency-free CLI and this package is designed to be a
*client* of it, not a reimplementation. That integration is not built — see
[Stubbed / absent](#stubbed--absent).

---

## Licence

The grammar is MIT, ported from `ing-bank/vscode-psl`; see `grammars/LICENSE`.
