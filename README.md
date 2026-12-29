# PSL for Fresh

> **Alpha.** Early public build, shared for testing. Expect rough edges, and
> check [Status](#status) for what is verified versus untested before relying on
> it for real work. Breaking changes to config and layout may happen without
> notice.

Profile Scripting Language (PSL) support for the [Fresh](https://getfresh.dev/)
editor — a core-banking language in the MUMPS/GT.M lineage.

Also ships a **MUMPS** grammar (`packages/mumps/`) for plain `.m` routines. The
two are independent packs: PSL is a language *built on* MUMPS, but the syntax is
completely different, so they do not share a grammar. See
[MUMPS support](#mumps-support).

The grammar is a port of the TextMate grammar from the
[vscode-psl](https://github.com/ing-bank/vscode-psl) extension (MIT).

**Verified against Fresh v0.5.13 on Linux**, with the editor-UI rows in the
Status table observed on v0.5.11. Live-buffer diagnostics need v0.5.13 or newer
(upstream #3970) — [measured](#diagnostics-refresh-on-save-everywhere-while-typing-from-fresh-v0513).

---

## How it works

The extension is two independent halves, and they fail separately. That is why
you can get highlighting with no diagnostics, or diagnostics with broken
colour.

- **Static half — colouring only.** `.sublime-syntax` grammars, loaded by
  Fresh's Rust/syntect highlighter. They have no understanding of the code:
  they match spans. No Node involved.
- **Dynamic half — language intelligence.** A Node language server speaking
  LSP over stdio, spawned by the editor. It parses with the bundled
  `@profile-psl/psl-parser` and lints with `@profile-psl/psl-linter`; this is
  where diagnostics, hover, completion and definition come from.

MUMPS gets the static half only — `merge-config.py` registers a server under the
PSL language key alone, because the bundled parser and linter are PSL-only.

**Install time** — what `install.sh` does, with no npm or pip:

```mermaid
flowchart TB
    CURL["curl -fsSL …/install.sh | sh"]
    VERIFY["download tarball<br/>verify SHA-256"]
    UNPACK["unpack to<br/>~/.local/share/psl-fresh/"]
    PACKS["packs →<br/>~/.config/fresh/languages/packages/"]
    MERGE["merge-config.py<br/>JSONC-aware, backs up first"]
    CONFIG["~/.config/fresh/config.json<br/>languages[lang] · lsp[lang]"]

    CURL --> VERIFY --> UNPACK
    UNPACK --> PACKS
    UNPACK --> MERGE --> CONFIG
```

**Runtime** — the two halves, meeting only in the editor:

```mermaid
flowchart LR
    subgraph staticside["Static half — no Node"]
        SYNTAX["*.sublime-syntax"]
    end

    subgraph dynamicside["Dynamic half — node, stdio"]
        SERVER["lsp/server.js"]
    end

    EDITOR["Fresh editor"]

    SYNTAX -->|"colour spans"| EDITOR
    EDITOR -->|"open, edit, cursor"| SERVER
    SERVER -->|"diagnostics, hover, jump"| EDITOR
```

Inside `lsp/server.js` the chain is one-directional: `parseText()` produces an
AST, `getDiagnostics()` decorates it, and every feature handler (`hover`,
`definition`, `completion`, `documentSymbol`, `signatureHelp`) reads that same
in-memory AST. Nothing is re-read from disk, and nothing crosses files.

Three details the diagrams cannot show:

- **Diagnostics are the linter's, not ours.** The server is a thin adapter. It
  wraps a linter *crash* into an error diagnostic rather than letting it look
  like "no problems found".
- **The LSP entry is matched by `name`, not index.** `merge-config.py` writes
  `lsp[language]` as an array and replaces only its own `psl-lsp` entry, so a
  server you configured yourself is left alone. Destructive edits are avoided;
  the file is backed up before any write.
- **The language key is the lowercased grammar `name:`** — `"profile scripting
  language"` — not the package id. This is the single most common mis-wiring,
  and the failure is silent: `No LSP server configured for language: ...`.

## What's here

```
packages/psl/package.json               language pack manifest
packages/psl/grammars/psl.sublime-syntax hand-converted PSL grammar, 34 contexts
packages/psl/grammars/LICENSE           MIT attribution
packages/mumps/package.json             MUMPS language pack manifest
packages/mumps/grammars/mumps.sublime-syntax  hand-written MUMPS grammar
lsp/server.js                           PSL language server (stdio JSON-RPC)
lsp/package.json                        the two @profile-psl packages it needs
lsp/scripts/fix-linter-esm.js           postinstall repair for those packages
lsp/test/smoke.js                       end-to-end LSP test over a real pipe
lsp/validate-manifest.js                validates package.json against Fresh's schema
```

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md) for the
development setup, the test standard, and what CI enforces. Versioning and the
release process are in [`RELEASING.md`](RELEASING.md).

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

### Quick install (recommended)

```sh
curl -fsSL https://github.com/Cr4tes/psl-fresh/releases/download/v0.2.0/install.sh | sh
```

That pins `v0.2.0`, so you get exactly what this page describes. To take
whatever the newest **stable** release is instead:

```sh
curl -fsSL https://github.com/Cr4tes/psl-fresh/releases/latest/download/install.sh | sh
```

`/releases/latest/` skips pre-releases, so the second form never hands you an
alpha — but it also means the page cannot tell you which version you will get,
which is why the pinned form comes first and the pin is what the README
otherwise documents. To pin a different version by hand, set
`PSL_FRESH_VERSION=<version>` (see the table below). The installer published
with a release is stamped to that release, so the URL you fetch decides the
version, not the script.

That downloads the release tarball, verifies its SHA-256, installs both packs
into `~/.config/fresh/languages/packages/`, and merges the required `languages`
and `lsp` entries into `~/.config/fresh/config.json` (backing the file up first).
It needs `curl`, `tar` and `python3` — but **not** npm or pip.

Environment overrides:

| Variable | Effect |
|---|---|
| `PSL_FRESH_VERSION` | Release to install (default `latest`) |
| `PSL_FRESH_PREFIX` | Install root (default `~/.local/share/psl-fresh`) |
| `PSL_FRESH_CONFIG_DIR` | Fresh config directory (default `~/.config/fresh`) |
| `PSL_FRESH_NO_LSP` | `1` installs grammar only: writes no language-server entry, and removes one an earlier install added |
| `PSL_FRESH_FORCE` | `1` reinstalls an already-present version |
| `PSL_FRESH_BASE_URL` | Alternate download base (mirrors) |

Node is needed only by the language server. If it is missing, the installer
still installs both grammars and prints a warning — highlighting works, but
diagnostics, hover and completion do not.

Node **22.12 or newer** is required to run the language server. That is a hard
floor, not a preference: the server loads `@profile-psl/psl-parser`, which is
an ES module, through `require()`, and `require(ESM)` is unflagged only from
22.12 on. On anything older the server exits at startup with
`SyntaxError: Unexpected token 'export'` (very old Node) or `ERR_REQUIRE_ESM`.

The installer therefore checks the Node it finds **before** it writes the
config. If that Node cannot start the server, the install still succeeds — the
grammar and highlighting are pure data and need no Node at all — but **no
language-server entry is written**, and the installer says which Node it found
and why. That matters more than it sounds: a stale entry makes Fresh spawn a
server that dies immediately, on every file open, with only a log line to show
for it. `PSL_FRESH_NO_LSP=1` asks for the same outcome explicitly, and also
removes an entry left by an earlier install.

On Node 22 the permission model exists as `--experimental-permission`; from Node
24 the stable `--permission` spelling is used. The installer detects the flag by
asking the binary rather than parsing its version, so both work.

The sandbox confines **the filesystem and child processes**. It reads only the
install directory, cannot write outside it, and cannot spawn a process. Network
access is *not* confined on Node 22 or 24, because those releases ship the
permission model without a net scope; the server is a stdio language server and
opens no sockets, so this gap is theoretical rather than exercised. `lsp/test/perm-controls.js`
checks this every run and reports which of the two outcomes the running Node
provides, so the limit is measured rather than assumed.

Restart Fresh afterwards; grammars are read at startup.

The steps below document what the installer does, for anyone installing by hand
or debugging an install.

### 1. Package type must be `"language"`, not `"bundle"`

This is the single most important finding, and it cost most of the debugging
time. Fresh v0.5.11's loader **silently ignores** a package whose manifest says
`"type": "bundle"` even though the schema's `PackageType` enum includes it.
A minimal probe package registered from neither `plugins/packages/` nor
`languages/packages/` and the grammar count never moved. Changing only the type
to `"language"` made it register immediately.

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

The `postinstall` hook runs `scripts/fix-linter-esm.js` automatically. This step
is mandatory: the `@profile-psl` packages ship ESM with extensionless relative
imports, which Node's resolver rejects, and the script repairs them. If you
upgrade the packages and the server fails to start, re-run it by hand:

```sh
node lsp/scripts/fix-linter-esm.js
```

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

"Verified" means the behaviour was observed in a running Fresh session
(v0.5.11 for the editor-UI rows, v0.5.13 for the diagnostics capture) or over a
real LSP pipe. Where a claim depends on the client version, the version is
named with it.

### Verified in the Fresh editor

| Item | Evidence |
|---|---|
| Package registers as a language pack | `fresh --cmd grammar list` → PSL row present |
| Grammar loads with all 9 extensions | server log `Loaded language pack grammar 'psl' ...` |
| Files are detected as PSL | status bar shows `Profile Scripting Language`; log `Detected language: profile scripting language` |
| Language server spawns | `pgrep -af 'psl-fresh/lsp/server.js'` → `node .../server.js --stdio` |
| LSP handshake completes | log: `Spawning LSP server 'psl-lsp'`, `LSP initialize result`, `Async LSP server initialized successfully` |
| **Diagnostics publish and render** | log: `Processing 4 push diagnostics from 'psl-lsp'` → `Applied 4 diagnostics to buffer BufferId(1)`; status bar reads `E:1 W:3` |
| **Diagnostics panel shows real messages** | `Diagnostics (Current File)` lists `[E] 12:13 Label "Main" does not start with lowercase.` plus three `[W]` doc/separator/spacing warnings |
| **Document symbols work via the editor** | `LSP` → *Go to LSP Symbol* returned `[method] Main  public void Main()`; log: `method=textDocument/documentSymbol` |
| Folding works | `▾` fold markers on block comments and braces, from the grammar's rules |
| **Hover, definition and completion work through the editor UI** | `Alt+K` on the `STORE` declaration rendered its signature `STORE(ID, RCTN, RNAME)` beneath the linter messages; `F12` on `runASampleJob` printed `Jumped to definition at …/Sample.PROC:3` and moved the cursor from Col 17 to Col 13; `Ctrl+Space` listed `if, else, for, while, do, quit, job, catch, return, throw, set, kill, lock` |
| **MUMPS grammar detects and highlights `.m`** | with the config override, the test file opens as `MUMPS`; `SET`/`WRITE`/`DO`/`QUIT`/`NEW`/`FOR`/`KILL` scoped as commands, `^TMP`/`^STRUTIL` as globals, `$HOROLOG` as intrinsic, strings and `!` format controls correct, `;` comments correct |
| **MUMPS highlights `.mac` / `.int` without any override** | a `.mac` file opened as `MUMPS` from the pack alone — only `.m` needs the pin |

### Diagnostics refresh: on save everywhere, while typing from Fresh v0.5.13

Whether the server is told about an edit at all is a property of the **client
version**, and the client had a two-step regression:

- **#3715** correctly stopped sending *range* edits to a server that declares
  `textDocumentSync.change: 1` (Full). This server declares exactly that,
  because a range edit means "typed fragment" to a server that reads a change's
  `text` as the whole document.
- **#3970** was supposed to send such servers the whole-document replacement
  instead. Until it landed they were sent **nothing**: captured from the
  server's actual stdin on Fresh v0.5.11,

  ```
  textDocument/didOpen      1
  textDocument/didChange    0
  ```

  #3970 ships in **v0.5.13** (2026-12-18). The same capture on v0.5.13, typing
  into a `.PROC` buffer, shows the fix doing exactly what it says:

  ```
  textDocument/didOpen      1
  textDocument/didChange   27
  textDocument/didSave      1
  ```

So on v0.5.13 and newer, diagnostics refresh while you type (debounced 200 ms).
On v0.5.12 and older they refresh when the file is **saved**, because the server
also watches the file it was handed and republishes when the bytes change. The
save path stays useful on every version: it is the only thing that notices an
edit made outside the editor, such as `git checkout`.

The two bounds: a `stat` poll per open document (400 ms by default, not an
inotify watch, because editors save by rename-and-replace), and one extra parse
per save. Both are tunable, and `didChange` is debounced, so a burst of
keystrokes costs one parse rather than one per character.

| Variable (server process) | Default | Effect |
|---|---|---|
| `PSL_FRESH_DIAGNOSTICS_DELAY` | `200` | Debounce after `didChange`, ms |
| `PSL_FRESH_WATCH_INTERVAL` | `400` | How often an open file's mtime is polled, ms |
| `PSL_FRESH_DISK_DELAY` | `150` | Settle time between noticing a change and reading it, ms |

A claim about the client is only worth the capture behind it, so the tool that
produced those numbers ships: `scripts/capture-lsp.sh` logs what the client
sends and then runs the server. Point the `lsp` entry's `command` at it, with
the server command as `args`, restart Fresh, type in a PSL buffer, then
`grep -o '"method":"[^"]*"' /tmp/psl-lsp-input.log | sort | uniq -c`
(`PSL_LSP_LOG` overrides the path). One caveat when reading it: the script's
`tee` outlives the server if the server dies at startup, so a process list
showing the wrapper is not evidence the server is alive — check for a `node`
process, or count `didOpen` frames.

### Verified over a raw LSP pipe

| Item | Result |
|---|---|
| `textDocument/hover` on a declared member | returns ` ```psl\npublic void Main()\n``` ` with correct range |
| `textDocument/documentSymbol` | `[{name:"Main", kind:6, detail:"void", ...}]` |
| `textDocument/completion` | keyword list (`if`, `else`, `for`, `set`, `quit`, …) |
| `textDocument/definition` | resolves `Main` to its declaration range, and `$$NEXT^PSLSEQ` to the local `NEXT` label |
| `publishDiagnostics` on disk change | a save republishes; identical bytes and closed documents publish nothing |
| `$/pslFresh/status` | reports open documents and watched files, so the watcher's lifetime is observable |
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
  `insertAtCursor` is plain text with no tabstops.
- **Host commands** (send / compile / run / refresh / test-compile / get over
  MRPC121). Fresh's process API is `spawnProcess` (deprecated),
  `spawnBackgroundProcess`, and `runOnTarget`/`machine.run` — all in a section
  the docs still mark unfinished. Not implemented here.
- **Cross-file features.** No workspace references, workspace symbols, or
  semantic rename. The parser builds no reference graph.
- **Label-level navigation across files.** `definition()` and `hover()` match
  the token under the cursor against members of the parser's `#PACKAGE` /
  `#CLASSDEF` model, which includes legacy MUMPS-style labels — the parser
  returns them as methods. So `F12` on the label in `$$NEXT^PSLSEQ("ENROLL")` or
  `NEXT^PSLSEQ` finds the `NEXT` declaration in the same file, and hover on it
  shows that declaration's signature. What still does not resolve is the
  **routine** half (`PSLSEQ`): it is a different program, and the parser builds
  no cross-file index. Cursor on the routine name therefore reports *No
  definition found* rather than jumping to an unrelated local label of the same
  spelling — pinned by `test/protocol.js`.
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
diagnostics array, and so did six other deliberately malformed samples. That is
upstream behaviour, not a defect in this package — do not file empty
diagnostics against the integration.

Real PSL files are C-like (`component ^Name`, `public void Main() { ... }`,
`/* DOC ... ENDDOC */`, `type String x = "y"`). The MUMPS-flavoured
`PROCESS ^X` / indented-dot-block samples copied from the grammar's test corpus
do **not** parse into members, so they yield no diagnostics either.

### Unverified

- **Token-level highlight correctness.** The grammar's rules are clearly
  active (fold markers come from them), but coloured spans were not compared
  against the reference by eye. Syntect mis-highlights silently rather than
  erroring, so this wants a human looking at a real file.
- **Behaviour on a real workspace.** Diagnostics were exercised against
  synthetic files. Rule severity/frequency on genuine code — and anything
  needing the host element index — is unknown.

---

## Tests and CI

One command runs everything:

```sh
sh scripts/run-tests.sh          # everything
sh scripts/run-tests.sh --fast   # skip the LSP suites
```

The runner executes each suite below, keeps going after a failure, and reports
all of them at the end rather than stopping at the first. CI calls this same
script, so a green build locally means a green build there.

| Suite | What it pins down |
| --- | --- |
| `packages/test_pack_structure.py` | Manifests are `type: "language"`, names match their directories, versions agree, grammars declare the extensions the manifest claims |
| `scripts/test_merge_config.py` | The config merger never clobbers: backs up first, refuses invalid JSON, merges additively, keeps the `lsp` entry as an array |
| `scripts/test_install_sh.py` | The installer against a real `file://` tarball: checksum mismatch, corrupt archive, re-runs, `PSL_FRESH_NO_LSP`, unparseable config |
| `scripts/test_assemble_release.py` | The release tarball contains what the installer needs and ships no tests, bytecode or git metadata |
| `scripts/test_repo_hygiene.py` | `node_modules` untracked, lockfile committable, every bundled dependency permissively licensed, CI wired correctly |
| `lsp/test/check-esm.mjs` | Every relative import in the bundled packages carries an extension (see below) |
| `lsp/test/smoke.js` | The language server starts and serves a document |
| `lsp/test/protocol.js` | LSP framing and protocol behaviour over a raw pipe |

The three `lsp/` suites need dependencies: run `npm ci` in `lsp/` once, then
`node scripts/fix-linter-esm.js`. Without them the runner says so and fails,
rather than silently passing. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the
development setup and the rule that a test must fail on the bug it claims to
catch.

### Why CI repairs ESM specifiers before testing

The published `@profile-psl` packages contain extensionless relative imports
(`from "./parser"`), which Node's ESM resolver rejects. An install therefore
runs `lsp/scripts/fix-linter-esm.js` to add the `.js` suffixes.

CI performs the same repair before testing — otherwise it would be testing a
tree no user ever gets. `lsp/test/check-esm.mjs` then verifies the repair
took; it is a hard failure, because a regression here means the language
server fails to start for everyone.

### Continuous integration

`.github/workflows/ci.yml` runs on every push and every pull request:

- `test` — the suite above on Node 22 and 24, since 22 is the documented
  floor and a newer-than-22 API would otherwise only surface for users. The
  sandbox suites run here too; on Node 22 that exercises the
  `--experimental-permission` spelling, on 24 the stable `--permission` one.
- `lint` — `sh -n` over the shell scripts, `py_compile` over Python,
  `node --check` over JavaScript, the workflow YAML parsed, and `install.sh`
  checked for `#!/bin/sh` plus bashisms that would break under `dash`.
- `ci-required` — a single aggregator job that fails unless both of the above
  succeed.

Branch protection requires **`ci-required`**, not the matrix jobs. Protection
names individual check contexts, so requiring the matrix directly would mean
that adding or removing a Node version leaves behind a required check which
never reports, blocking every pull request forever. One stable name avoids
that. A pull request cannot merge while it is red.

### Dependency audit

CI runs `npm audit --audit-level=high` and fails on high or critical
advisories. There is one known **moderate** advisory that is not fixable today:

- **`minimatch` &lt; 11.0.8** (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4), pulled
  in transitively by `@profile-psl/psl-linter`.
- The patched versions (11.0.8+) **removed `makeRe()`**, which is the only
  minimatch API the linter uses. Overriding to a patched version breaks the
  linter outright, so the fix is not available without patching the linter
  itself, and there is no newer `psl-linter` release (2.1.0 is latest).
- Real exposure is low: the globs come from the linter's own config file, not
  from untrusted input, and only `makeRe` is called (neither `escape()` nor
  user-supplied pattern amplification is on the path).

This is a deliberate, documented exception rather than an oversight. Revisit
it when `@profile-psl/psl-linter` publishes a release that accepts minimatch
11; it is tracked upstream as
[ing-bank/psl-linter#14](https://github.com/ing-bank/psl-linter/issues/14)
and on our side as
[#1](https://github.com/Cr4tes/psl-fresh/issues/1).

### Automated dependency updates

[Dependabot](https://docs.github.com/en/code-security/dependabot) watches the
repository through `.github/dependabot.yml`:

- **npm** in `/lsp`, weekly. That is the only directory with a manifest — the
  packs under `packages/` declare no dependencies, so scanning them would
  report nothing.
- **github-actions** in `/`, monthly, because a stale action keeps working
  until the runner drops the Node version it targets.

Minor and patch updates arrive grouped, majors separately, so a breaking bump
is not buried inside a routine one. Updates land as normal pull requests: they
go through the same `ci-required` gate as any human change and **nothing is
auto-merged**.

`minimatch` is explicitly ignored. It is only reachable through
`@profile-psl/psl-linter`, which pins `^9.0.3`, and the only fix is a version
that removes `makeRe()` and breaks the linter — so Dependabot cannot produce a
mergeable pull request for it, and would otherwise open an unusable one every
week. That suppression is paired with this section: the hygiene suite fails if
`minimatch` is ignored here without being explained, or if the explanation is
removed while the ignore remains.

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
- `SyntaxError: Unexpected token 'export'` from `lsp/server.js` at
  `require("@profile-psl/psl-parser")` means the Node running the server is too
  old to load an ES module from `require()`; the server needs 22.12+. Older
  Node 12–20 gives `ERR_REQUIRE_ESM` for the same reason. Check with
  `node --version`, then re-run the installer on a 22.12+ Node: it rewrites the
  entry for the Node it finds on `PATH`.

---

## Licence

MIT; see `LICENSE`. The PSL grammar is a port of the TextMate grammar from the
`vscode-psl` extension, MIT-licensed. Attribution is preserved in
`packages/psl/grammars/LICENSE` and the root `LICENSE`.

### Third-party code in the release tarball

The release artifact bundles the language server's dependencies so that
installing does not require npm. Every bundled package is permissively licensed,
and each ships its own licence file inside the tarball under
`lsp/node_modules/<package>/`:

| Package | Licence |
|---|---|
| `@profile-psl/psl-parser`, `@profile-psl/psl-linter` | MIT |
| `fs-extra`, `jsonfile`, `universalify`, `jsonc-parser`, `commander`, `brace-expansion`, `balanced-match` | MIT |
| `minimatch` | ISC |
| `graceful-fs` | Blue Oak 1.0.0 |

MIT and ISC require only that the copyright notice and permission text travel
with the code, which the bundled licence files satisfy. The Blue Oak Model
License requires that recipients receive the licence text or a link to it; the
bundled `graceful-fs/LICENSE.md` satisfies that.

No GPL, AGPL, LGPL, MPL or other copyleft-licensed code is redistributed, so
there is no obligation to publish source beyond what MIT already implies.
