#!/bin/sh
# Run the whole test suite.
#
# One definition of "the tests", used by CI and by hand, so the two cannot
# drift. Each suite is independent; the runner reports every failure rather
# than stopping at the first, because a red build should show the whole picture.
#
# Usage:  scripts/run-tests.sh [--fast]
#
#   --fast   skip the LSP suites, which spawn processes and take a few seconds

set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAST=0
[ "${1:-}" = "--fast" ] && FAST=1

FAILED=""
PASSED=0

run() {
    name="$1"
    shift
    printf '\n== %s ==\n' "$name"
    if "$@"; then
        PASSED=$((PASSED + 1))
    else
        FAILED="$FAILED\n  - $name"
    fi
}

# The LSP needs its dependencies present. In CI this runs after `npm ci`; by
# hand it means the developer has installed them once.
have_lsp_deps() {
    [ -f "$ROOT/lsp/node_modules/@profile-psl/psl-parser/package.json" ]
}

run "package structure"  python3 "$ROOT/packages/test_pack_structure.py"
run "config merger"      python3 "$ROOT/scripts/test_merge_config.py"
run "installer"          python3 "$ROOT/scripts/test_install_sh.py"
run "release assembly"   python3 "$ROOT/scripts/test_assemble_release.py"
run "repo hygiene"       python3 "$ROOT/scripts/test_repo_hygiene.py"

if [ "$FAST" = "1" ]; then
    printf '\n-- LSP suites skipped (--fast)\n'
elif have_lsp_deps; then
    run "ESM repair"     node "$ROOT/lsp/test/check-esm.mjs"
    run "LSP smoke"      node "$ROOT/lsp/test/smoke.js"
    run "LSP protocol"   node "$ROOT/lsp/test/protocol.js"
    # The sandbox suites are what make the security claim testable rather than
    # asserted: perm-sandbox proves the server works confined, perm-controls
    # proves the confinement actually denies. Skipped automatically when the
    # node in use has no permission model (Node < 20).
    if node -e '' >/dev/null 2>&1 && node "$ROOT/lsp/test/perm-controls.js" >/dev/null 2>&1; then
        run "LSP sandbox"    node "$ROOT/lsp/test/perm-sandbox.js"
        run "sandbox denies" node "$ROOT/lsp/test/perm-controls.js"
    else
        printf '\n-- sandbox suites skipped (node has no permission model)\n'
    fi
else
    printf '\n!! LSP dependencies are not installed; skipping the LSP suites.\n'
    printf '   Run `npm ci` in lsp/ (then `node scripts/fix-linter-esm.js`) to enable them.\n'
    FAILED="$FAILED\n  - LSP suites (dependencies not installed)"
fi

printf '\n=========================================\n'
if [ -n "$FAILED" ]; then
    printf 'FAILED suites:%b\n' "$FAILED"
    printf '%d suite(s) passed\n' "$PASSED"
    exit 1
fi
printf 'All %d suites passed\n' "$PASSED"
