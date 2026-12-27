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

# Stamp the release version into every manifest that ships. VERSION is the
# authoritative version — it comes from the tag — but Fresh displays each pack's
# package.json version and npm reports lsp/package.json, so the release would
# carry three copies of one fact and drift the moment a tag is cut without
# editing all of them. Writing all three from the single tag-derived input means
# drift cannot happen. Only the artifact is stamped: the source tree keeps its
# own development version.
for manifest in "$STAGE/packages/psl/package.json" \
                "$STAGE/packages/mumps/package.json" \
                "$STAGE/lsp/package.json"; do
    [ -f "$manifest" ] || continue
    python3 - "$manifest" "$VERSION" <<'PY'
import json, sys
path, version = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8") as fh:
    data = json.load(fh)
data["version"] = version
with open(path, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2, ensure_ascii=False)
    fh.write("\n")
PY
    grep -q "\"version\": \"$VERSION\"" "$manifest" || die "version stamp failed for $manifest"
done

# Test-only and maintenance-only files must not ship: lsp/test needs the
# runner, lsp/scripts exists to repair an install, and the packages/ tree
# carries its own test file next to the manifests.
rm -rf "$STAGE/lsp/test" "$STAGE/lsp/scripts"
rm -f "$STAGE/packages"/test_*.py
rm -rf "$STAGE/packages/__pycache__"

# Drop the dev-only dependency tree. lsp/package.json declares ajv as a
# devDependency for validate-manifest.js, a maintainer tool that is neither
# shipped nor run at install time, and the release workflow installs with
# `npm ci` WITHOUT --omit=dev so it is fully present in the checkout. Copying
# node_modules wholesale therefore shipped ~3 MB of ajv and its transitive
# deps that no shipped code path ever loads. Pruning here is safe because the
# server's runtime closure is only fs-extra, minimatch and the two
# @profile-psl packages; lsp/test/smoke.js and perm-sandbox.js prove it on the
# pruned tree.
for pkg in ajv ajv-formats fast-deep-equal fast-uri json-schema-traverse require-from-string; do
    rm -rf "$STAGE/lsp/node_modules/$pkg"
done
rm -f "$STAGE/lsp/package-lock.json" "$STAGE/lsp/validate-manifest.js"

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
