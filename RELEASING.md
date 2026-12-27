# Release strategy

How this project versions, tags, and eventually graduates out of alpha.

## Current state (alpha)

The repository is **public** and the project is in **alpha**, shared so that
colleagues can test it. The first release is tagged `v0.1.0-alpha` and marked as
a pre-release on GitHub.

Alpha is accurate, not modest: the language server is verified over a raw LSP
pipe but several features have never been exercised through the editor UI, and
diagnostics refresh only on save. See the README's **Status** section for the
per-item breakdown.

Because alpha releases are pre-releases, and GitHub's `/releases/latest/`
shortcut skips pre-releases, the install URL must pin the version:

```sh
curl -fsSL https://github.com/Cr4tes/psl-fresh/releases/download/v0.1.0-alpha/install.sh | sh
```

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

## Cutting a release

The release is built by CI, not by hand:

1. Tag and push: `git tag v0.2.0 && git push origin v0.2.0`.
2. The `release` workflow runs `npm ci`, repairs the ESM specifiers, runs the
   smoke test, assembles `psl-fresh.tar.gz` + `.sha256` + `install.sh`, and
   publishes them.

**The version suffix decides whether the release is a pre-release.** A tag
containing a `-` (`v0.2.0-alpha`, `v0.2.0-rc.1`) publishes as a GitHub
pre-release, is hidden from `/releases/latest/`, and says so in its notes. A tag
without one (`v0.2.0`) publishes as a stable release and becomes what
`/releases/latest/` points at. Nothing else needs editing to change the kind —
and nothing can accidentally publish a stable tag as an alpha.

**No manifest versions need bumping by hand.** The assembler writes the tag
derived version into `packages/psl/package.json`, `packages/mumps/package.json`
and `lsp/package.json` in the staged tree, so the three copies cannot disagree
with the tag or with `VERSION`. The source tree keeps its own development
version; only the artifact is stamped. (Before this, a release cut without
editing all three published a version nobody chose.)

Never upload assets by hand; a hand-built tarball would not be the one the
smoke test validated.

## Release notes

Each release gets a short note with three sections, in this order:

- **Works** — what was actually exercised in the editor.
- **Known broken** — limitations users will hit, and what to do about each.
- **Not yet tested** — honest holds, not silence.

The third section is the one people skip. Keep it. A user who finds an untested
path was labelled is not surprised; one who finds it undocumented stops trusting
the rest.

## Graduating from alpha

Leaving alpha is a decision, not a drift. It should happen when at least one of
these is true:

- Saving refreshes diagnostics, so the pack is usable for typed-then-check work
  rather than open-then-restart. **Met, and it cannot regress.** The server
  watches the file it was handed and republishes when it is saved, which covers
  every Fresh version. Live-buffer diagnostics are not in our hands: they need
  the client to send `didChange`, which it did not for full-sync servers until
  **v0.5.13** (#3970). Name that version in the release notes rather than
  holding the release for it — the README's "Diagnostics refresh" section has
  the split, and `scripts/capture-lsp.sh` is how anyone re-checks it.
- The grammar is good enough that someone other than the author would
  realistically daily-drive it.
- The testing colleagues report it is stable enough to trust.

## Public-release checklist

Already done for the alpha:

- Secrets scan over the whole tree, including docs and test fixtures.
- Licence compatibility confirmed, and the bundled third-party tree audited:
  everything redistributable (MIT/ISC/Blue Oak), no copyleft.
- `.github/ISSUE_TEMPLATE/` present.
- `CONTRIBUTING.md` present: no edits to `lsp/node_modules/`, feature branch and
  commit conventions, and that documentation claims must be verified.
- Dependabot configured (`.github/dependabot.yml`) for npm in `/lsp` and GitHub
  Actions, with `minimatch` ignored and the reason documented in the README.
- Repository is public; `v0.1.0-alpha` tagged as a pre-release.

Still open before a stable release:

1. **Confirm the README's Status table still matches reality**, then drop the
   alpha banner.
2. **Tag `v1.0.0`** and write the release note with the three-section format
   above, marking it stable.
