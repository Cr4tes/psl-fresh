# Contributing

Thanks for helping. This project is public so that people can test it and report
what breaks — see the README's
[Status](README.md#status-verified-vs-stubbed-vs-unverified) section for what is
verified and what is not.

The one rule that matters here: **do not claim something works unless you ran
it.** This codebase talks to an unfinished editor whose surfaces move, so a
plausible-looking change can be wrong in a way only a real run reveals. That
standard is applied to the docs, the tests and the release notes alike.

## Before you start

- **Bugs and feature requests:** use the issue templates in
  [`.github/ISSUE_TEMPLATE/`](.github/ISSUE_TEMPLATE/). The bug template asks
  for your Fresh version and Node version because both have broken things here
  before.
- **Anything larger than a small fix:** open an issue first. The extension,
  grammar and config surfaces are still moving, so it is worth checking that a
  change will land before you write it.
- **Security issues:** please do not open a public issue. Contact the
  maintainer directly.

## Setting up

You need Node **22.12 or newer** — the language server loads an ES module
through `require()`, which is unflagged from 22.12, and 22 is the oldest line
still receiving security fixes — plus Python 3 for the test suites.

```sh
git clone https://github.com/Cr4tes/psl-fresh.git
cd psl-fresh

# The LSP suites need these once:
cd lsp
npm ci
node scripts/fix-linter-esm.js
cd ..
```

`npm ci` requires `lsp/package-lock.json`, which is tracked deliberately — it
pins the exact tree that gets packaged. Do not replace it with `npm install`
output or delete it.

`scripts/fix-linter-esm.js` is **load-bearing**: the published `@profile-psl`
packages ship extensionless relative imports that Node's ESM resolver rejects,
so an install has to repair them. CI runs the same script, which means the
tests exercise the tree a user actually gets. If upstream ever fixes their
specifiers, this script should stop being necessary — that is tracked as an open
question in [`RELEASING.md`](RELEASING.md).

## Running the tests

One command runs everything:

```sh
sh scripts/run-tests.sh          # everything
sh scripts/run-tests.sh --fast   # skip the LSP suites
```

The runner executes each suite, keeps going after a failure, and reports all of
them at the end. CI calls this same script, so green locally means green there.
If the LSP suites print a warning that dependencies are missing, that is a real
failure, not a skip — run `npm ci` in `lsp/`.

To add a test, find the suite that owns the behaviour rather than making a new
file. The suites are described in the README's
[Tests and CI](README.md#tests-and-ci) section.

### A test is not real until it fails on the bug it claims to catch

This is the standard here, and it is not ceremony. Write the test, then
deliberately reintroduce the bug and confirm the test goes red. A test that
passes both before and after your fix is testing nothing, and one that passes
for the wrong reason is worse — an early harness of ours reported "caught"
because imports were failing, not because the assertion worked.

## What CI enforces

Every push and pull request runs `.github/workflows/ci.yml`:

- **`test`** — the suite above on Node 22 and 24.
- **`lint`** — `sh -n` over the shell scripts, `py_compile` over Python,
  `node --check` over JavaScript, workflow YAML parsed, and `install.sh`
  checked for `#!/bin/sh` plus bashisms that would break under `dash`.
- **`ci-required`** — one aggregator job that fails unless both succeed.

Branch protection requires **`ci-required`** only. A pull request cannot merge
while it is red, so run the suite before you open one.

`install.sh` must stay POSIX `sh`. It is the first thing a user runs, so it
cannot assume bash: no `[[ ]]`, no `local`, no `pipefail`, no `BASH_SOURCE`.

## Dependency audit

CI runs `npm audit --audit-level=high` and fails on high or critical
advisories. Do not silence an advisory to go green; fix it or document it.

Run the audit before you commit and try to fix what it reports:

```sh
cd lsp
npm audit
```

There is exactly one known **moderate** advisory, `minimatch` via
`@profile-psl/psl-linter`, and it is deliberate: the patched versions removed
`makeRe()`, which is the only minimatch API the linter uses, so overriding
would break the linter outright. The reasoning and the upstream tracking issue
are in the README's [Dependency audit](README.md#dependency-audit) section. If
you add a *new* advisory, it needs the same treatment — or better, a fix.

Dependabot opens dependency and GitHub Actions updates against this repository
(see [`.github/dependabot.yml`](.github/dependabot.yml)). Review them like any
other pull request: they run the same `ci-required` gate, and nothing is
auto-merged. `minimatch` is ignored on purpose — see the README section above
before "fixing" it.

## A hard rule: `lsp/node_modules/`

**Never commit or edit `lsp/node_modules/`.** It is vendored output, not source.
It is gitignored, and `scripts/test_repo_hygiene.py` asserts that it stays that
way. If you think you need to change something in there, the change actually
belongs in `lsp/scripts/fix-linter-esm.js` or in the manifest — open an issue
and we will work out which.

The same applies to `build/`, `__pycache__/` and `*.pyc`; all are gitignored,
and the hygiene suite checks the bytecode ones specifically because they have
leaked into commits here before.

## Commits and branches

Work on a branch, not on `main`:

```sh
git switch -c fix/stale-diagnostics
```

Commit messages are **imperative, sentence case, no trailing period** — a
description of what the commit does, not a conventional-commit prefix. Match
what is already in `git log`:

```
Add installer, release assembler, test suite and CI for v0.1.0-alpha
Correct platform claim: tested on Bluefin/GNOME, not Fedora
Stamp the release version into the published installer
```

Keep a commit to one idea. If the subject needs "and", it is probably two
commits.

## Changing docs

Documentation here makes claims, and claims get checked. When you touch a doc:

- **Run what you describe.** If you document an install path, install with it.
  If you document a command, run it. A step that was never executed should say
  so in the text.
- **The README's Status table is the contract.** If your change makes a listed
  limitation untrue, remove the limitation *and* verify the replacement. If it
  adds a limitation, add it — including under "Not yet tested" if you have not
  tested it.
- **No employer names in README prose.** `scripts/test_repo_hygiene.py` fails
  the build on this; the term belongs in attribution and licence text only.
- **No catalogue of upstream defects.** It is not maintainable, and a bug that
  is fixed upstream leaves the doc wrong. Track specific upstream issues by
  link instead.

## Licence and third-party code

The project is MIT (see `LICENSE`). The release tarball bundles third-party
packages, so:

- **Only permissively licensed dependencies.** The hygiene suite checks every
  bundled dependency's licence identifier and refuses copyleft.
- **Keep licence texts.** Every bundled package must still ship its licence
  file; this is also asserted, not assumed.
- **Update the root `LICENSE`.** It enumerates the bundled third-party code. If
  you add a dependency that lands in the tarball, add it there too.

If you are unsure whether something may be redistributed, ask before adding it.
Removing a dependency from a published release afterwards is far more work than
a question now.

## Reporting a bug well

The most useful report includes:

- `fresh --version` and `node --version`.
- Which file extension you were editing (`.psl`, `.m`, `.mac`, …).
- The exact diagnostic, or what you expected versus what happened.
- For a language-server problem, the log from
  `~/.local/state/fresh/logs/lsp/<language name>-<pid>.log`.

Two known behaviours are worth checking before you file:

- **Diagnostics refresh on save on Fresh 0.5.12 and older, and while typing from
  0.5.13.** If they look stale, check `fresh --version` before filing, and note
  that `scripts/capture-lsp.sh` shows whether the client is sending edits at all
  (README, "Diagnostics refresh").
- **`.m` collides with Objective-C.** The extension needs a config override,
  documented in the README. Without it, a `.m` file may not open as MUMPS.

## Thank you

Public testing exists to find the rough edges that testing in the author's own
environment never surfaces. If something here is wrong or unclear, that is
useful information — say so.
