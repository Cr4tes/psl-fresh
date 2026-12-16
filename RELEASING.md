# Release strategy

How this project versions, tags, and eventually graduates. Written now, while
the repo is private, so the open-source decision is a switch to flip rather than
a pile of files to invent at the last minute.

## Current state (pre-release)

Nothing has been released. The repository is private and there are no tags.

That is accurate, not modest: the language server is verified over a raw LSP
pipe but several features have never been exercised through the editor UI, and
one whole class of behaviour (diagnostics refreshing on edit) is blocked on an
upstream Fresh defect. See the README's **Status** section for the per-item
breakdown. Call it **0.1.0-pre** internally if a version string is needed.

## Versioning

[Semantic Versioning](https://semver.org/), with a caveat the README already
makes explicit: **Fresh itself is pre-1.0 and its language-pack and LSP config
surfaces are still moving.** A minor Fresh release has already changed grammar
resolution behaviour under us. So:

- **Major** — a change that breaks existing user config, or drops a supported
  file extension.
- **Minor** — a new pack, a new set of extensions, new LSP capability.
- **Patch** — grammar fixes, syntax corrections, README corrections.

Fresh-version compatibility is not part of the version number. It is documented
in each release note, because it is a range, not a promise.

## Release gates

A release is not cut until all of these hold. This is the whole strategy; the
rest is mechanics.

1. **Install from a clean config works.** A fresh `~/.config/fresh/` with only
   the documented steps, not a directory that has been hand-tweaked during
   development.
2. **Both packs register.** `fresh --cmd grammar list` shows PSL and MUMPS, and
   `.m` opens as `MUMPS` with the documented config pin.
3. **The LSP server starts and answers.** `node lsp/test/smoke.js` passes.
4. **The README's Status table matches reality.** If a claim was never run, it
   says so or it is removed. This is the gate most likely to be skipped and the
   one that matters most for trust.
5. **`lsp/scripts/fix-linter-esm.js` is still needed, or has been removed.**
   If upstream fixes their ESM specifiers, the script must stop being
   load-bearing.

## Release notes

Each release gets a short note with three sections, in this order:

- **Works** — what was actually exercised in the editor.
- **Known broken** — upstream limitations users will hit, with the issue link.
- **Not yet tested** — honest holds, not silence.

The third section is the one people skip. Keep it. A user who finds an untested
path was labelled is not surprised; one who finds it undocumented stops trusting
the rest.

## Open-source triggers

Going public is a decision, not a drift. It should happen when at least one of
these is true:

- The Fresh `didChange` defect (#4002) is fixed or worked around, so the pack
  delivers correct diagnostics in normal editing. **This is the strongest
  candidate** — publishing an editor extension whose errors go stale mid-edit
  invites exactly the bug reports the README already documents.
- The grammar is good enough that someone other than the author would
  realistically daily-drive it.
- Someone asks for it because they want to use it.

## Open-sourcing checklist

When the decision is made, in order:

1. **Re-run the secrets scan over the whole tree**, not just the files touched
   in a given change. ING tooling was the original context; confirm no internal
   hostnames, addresses, or credentials leaked into docs or test fixtures.
2. **Confirm licence compatibility.** Root is MIT; the PSL grammar is an MIT
   port with attribution preserved in `packages/psl/grammars/LICENSE` and the
   root `LICENSE`. The MUMPS grammar is original.
3. **Verify no `node_modules/` or lockfile is tracked.** The dependency tree is
   mutated at install time by `scripts/fix-linter-esm.js`, so a committed tree
   would be a lie.
4. **Fill in `.github/ISSUE_TEMPLATE/`** — already present, review the contact
   links resolve.
5. **Add a `CONTRIBUTING.md`** covering: no changes to `lsp/node_modules/`, the
   feature branch + conventional commit convention, and that docs claims must
   be verified.
6. **Tag `v0.1.0`** on the commit that flips visibility, and write the first
   release note with the three-section format above.
7. **Flip visibility to public**, then announce. Not before.

## What open-sourcing does not change

The `psl-zed` host-command layer stays separate and stays private. This repo is
a client of it, never a copy, and the MRPC121 integration is not built. Nothing
in this repository's history should ever be amended to add it.
