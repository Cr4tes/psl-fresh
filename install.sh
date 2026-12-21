#!/bin/sh
# psl-fresh installer
#
# Installs PSL and MUMPS language packs for the Fresh editor, plus the optional
# PSL language server.
#
#   curl -fsSL https://github.com/Cr4tes/psl-fresh/releases/download/v0.1.0-alpha/install.sh | sh
#
# The version defaults to "latest" in the repo, but the release workflow
# stamps the real version into the copy it publishes. That is required here:
# alpha releases are GitHub pre-releases, which /releases/latest/ skips, so a
# shipped installer that still said "latest" would 404 on every download.
# Once a stable release exists, the /releases/latest/download/install.sh form
# works on its own and stamping becomes a no-op.
#
# Environment:
#   PSL_FRESH_VERSION   release to install (default: latest)
#   PSL_FRESH_PREFIX    install root (default: ~/.local/share/psl-fresh)
#   PSL_FRESH_BASE_URL  override the download base URL (mirrors, offline testing)
#   PSL_FRESH_CONFIG_DIR  override Fresh's config dir (default: ~/.config/fresh)
#   PSL_FRESH_NO_LSP    set to 1 to skip the language server
#   PSL_FRESH_FORCE     set to 1 to reinstall an existing version
#
# This script is POSIX sh. It does not require npm, pip, or a writable system
# prefix. Node is needed only for the language server, and its absence is a
# warning, not a failure.

set -eu

REPO="Cr4tes/psl-fresh"
VERSION="${PSL_FRESH_VERSION:-latest}"
PREFIX="${PSL_FRESH_PREFIX:-$HOME/.local/share/psl-fresh}"
FRESH_CONFIG_DIR="${PSL_FRESH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/fresh}"
FRESH_PACKAGES="$FRESH_CONFIG_DIR/languages/packages"
NO_LSP="${PSL_FRESH_NO_LSP:-0}"
FORCE="${PSL_FRESH_FORCE:-0}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

# --- prerequisites ---------------------------------------------------------

command -v curl >/dev/null 2>&1 || die "curl is required"
command -v tar  >/dev/null 2>&1 || die "tar is required"
command -v python3 >/dev/null 2>&1 || die "python3 is required (config merge)"

if [ -n "${PSL_FRESH_BASE_URL:-}" ]; then
    BASE="${PSL_FRESH_BASE_URL%/}"
elif [ "$VERSION" = "latest" ]; then
    BASE="https://github.com/$REPO/releases/latest/download"
else
    BASE="https://github.com/$REPO/releases/download/v$VERSION"
fi

TARBALL="psl-fresh.tar.gz"
CHECKSUM="$TARBALL.sha256"

# --- download & verify -----------------------------------------------------

TMPDIR_INSTALL="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_INSTALL"' EXIT INT TERM

say "downloading $BASE/$TARBALL"
curl -fsSL "$BASE/$TARBALL" -o "$TMPDIR_INSTALL/$TARBALL" \
    || die "download failed; check that release v$VERSION exists"
curl -fsSL "$BASE/$CHECKSUM" -o "$TMPDIR_INSTALL/$CHECKSUM" \
    || die "checksum download failed"

say "verifying checksum"
(
    cd "$TMPDIR_INSTALL"
    # Accept both "hash  file" and bare-hash files.
    if grep -q ' ' "$CHECKSUM"; then
        grep " $TARBALL\$" "$CHECKSUM" | sha256sum -c - >/dev/null 2>&1 \
            || die "checksum mismatch — refusing to install"
    else
        expected="$(tr -d '[:space:]' < "$CHECKSUM")"
        actual="$(sha256sum "$TARBALL" | cut -d' ' -f1)"
        [ "$expected" = "$actual" ] || die "checksum mismatch — refusing to install"
    fi
)

tar -xzf "$TMPDIR_INSTALL/$TARBALL" -C "$TMPDIR_INSTALL" \
    || die "archive is corrupt"

SRC="$TMPDIR_INSTALL/psl-fresh"
[ -d "$SRC" ] || die "archive layout unexpected: no psl-fresh/ directory"

# The release ships its version so we can report it honestly.
INSTALLED_VERSION="$(cat "$SRC/VERSION" 2>/dev/null || echo "$VERSION")"

# --- install tree ----------------------------------------------------------

DEST="$PREFIX/$INSTALLED_VERSION"
if [ -d "$DEST" ] && [ "$FORCE" != "1" ]; then
    say "already installed: $DEST (set PSL_FRESH_FORCE=1 to reinstall)"
else
    mkdir -p "$PREFIX"
    rm -rf "$DEST.partial"
    cp -R "$SRC" "$DEST.partial"
    rm -rf "$DEST"
    mv "$DEST.partial" "$DEST"
    say "installed: $DEST"
fi

# --- language packs --------------------------------------------------------

mkdir -p "$FRESH_PACKAGES"
for pack in psl mumps; do
    [ -d "$DEST/packages/$pack" ] || die "release is missing packages/$pack"
    rm -rf "$FRESH_PACKAGES/$pack"
    cp -R "$DEST/packages/$pack" "$FRESH_PACKAGES/$pack"
    say "pack:     $FRESH_PACKAGES/$pack"
done

# --- config ----------------------------------------------------------------

mkdir -p "$FRESH_CONFIG_DIR"
python3 "$DEST/scripts/merge-config.py" \
    "$FRESH_CONFIG_DIR/config.json" "$DEST" \
    || die "config merge failed; see the message above"

# --- language server -------------------------------------------------------

if [ "$NO_LSP" = "1" ]; then
    say "lsp:      skipped (PSL_FRESH_NO_LSP=1)"
elif ! command -v node >/dev/null 2>&1; then
    say ""
    say "warning: node was not found on PATH."
    say "         Syntax highlighting will work; the PSL language server"
    say "         (diagnostics, hover, completion) will not start."
    say "         Install Node 22+ and re-run, or add the lsp entry by hand."
else
    NODE_VERSION="$(node --version 2>/dev/null || echo unknown)"
    # The language server is sandboxed via Node's permission model (Node 20+).
    # Below that it still starts, but with no confinement at all, which is the
    # opposite of what the installer is supposed to guarantee. Warn loudly
    # rather than refuse: highlighting is unaffected and a hard failure would
    # strand users on a working-enough setup.
    NODE_MAJOR="$(printf '%s' "$NODE_VERSION" | sed -n 's/^v\([0-9][0-9]*\).*/\1/p')"
    if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -lt 22 ]; then
        say "lsp:      enabled (node $NODE_VERSION)"
        say ""
        say "warning: node $NODE_VERSION is older than 22, the version this"
        say "         project supports. The language server will run WITHOUT"
        say "         the sandbox that keeps it confined to its own directory."
        say "         Upgrade to Node 22 or newer to get the sandboxed server."
    else
        say "lsp:      enabled (node $NODE_VERSION)"
    fi
fi

# --- receipt ---------------------------------------------------------------

RECEIPT="$PREFIX/install-receipt.json"
cat > "$RECEIPT" <<EOF
{
  "version": "$INSTALLED_VERSION",
  "prefix": "$DEST",
  "installed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "source": "$BASE"
}
EOF

say ""
say "PSL and MUMPS packs installed."
say "Restart Fresh to pick up grammar changes."
say ""
say "  Fresh must be restarted for new grammars to register."
say "  Config is at $FRESH_CONFIG_DIR/config.json"
say ""
say "Note: .m files now open as MUMPS. If you also edit Objective-C, use"
say "      Ctrl+P -> Set Language for individual files."
