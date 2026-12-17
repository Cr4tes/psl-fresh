#!/bin/sh
# Assemble the release tree and tarball.
#
# Extracted from the GitHub Actions workflow so that it can be run and tested
# locally. The workflow calls this script rather than reimplementing it, which
# is the only way to be sure the artifact CI publishes is the artifact this
# repository can actually build.
#
# Usage:  scripts/assemble-release.sh <repo-root> <version> [<out-dir>]
#
# Produces: <out-dir>/psl-fresh.tar.gz
#           <out-dir>/psl-fresh.tar.gz.sha256
#           <out-dir>/psl-fresh/  (the unpacked tree, for inspection)

set -eu

ROOT="${1:?usage: assemble-release.sh <repo-root> <version> [<out-dir>]}"
VERSION="${2:?usage: assemble-release.sh <repo-root> <version> [<out-dir>]}"
OUT="${3:-$ROOT/build}"

die() { printf 'assemble-release: error: %s\n' "$*" >&2; exit 1; }

[ -d "$ROOT" ] || die "no such repo root: $ROOT"
[ -f "$ROOT/install.sh" ] || die "$ROOT does not look like the psl-fresh repo"

STAGE="$OUT/psl-fresh"
rm -rf "$OUT"
mkdir -p "$STAGE"

# Everything the installer needs at runtime, and nothing else.
cp -R "$ROOT/packages" "$STAGE/packages"
cp -R "$ROOT/lsp" "$STAGE/lsp"
mkdir -p "$STAGE/scripts"
cp "$ROOT/scripts/merge-config.py" "$STAGE/scripts/merge-config.py"
cp "$ROOT/install.sh" "$STAGE/install.sh"
cp "$ROOT/README.md" "$ROOT/LICENSE" "$STAGE/"
printf '%s\n' "$VERSION" > "$STAGE/VERSION"

# Test-only and maintenance-only files must not ship: lsp/test needs the
# runner, lsp/scripts exists to repair an install, and the packages/ tree
# carries its own test file next to the manifests.
rm -rf "$STAGE/lsp/test" "$STAGE/lsp/scripts"
rm -f "$STAGE/packages"/test_*.py
rm -rf "$STAGE/packages/__pycache__"

# Sanity: a release with no grammar or no server is not a release.
[ -f "$STAGE/packages/psl/grammars/psl.sublime-syntax" ] || die "PSL grammar missing from stage"
[ -f "$STAGE/packages/mumps/grammars/mumps.sublime-syntax" ] || die "MUMPS grammar missing from stage"
[ -f "$STAGE/lsp/server.js" ] || die "language server missing from stage"
[ -d "$STAGE/lsp/node_modules" ] || die "lsp/node_modules missing; run npm ci first"
[ -f "$STAGE/scripts/merge-config.py" ] || die "config merger missing from stage"
[ -f "$STAGE/VERSION" ] || die "VERSION missing from stage"

tar -czf "$OUT/psl-fresh.tar.gz" -C "$OUT" psl-fresh
( cd "$OUT" && sha256sum psl-fresh.tar.gz > psl-fresh.tar.gz.sha256 )

printf 'assembled %s (%s)\n' "$OUT/psl-fresh.tar.gz" "$(cat "$STAGE/VERSION")"
