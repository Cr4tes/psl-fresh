#!/bin/sh
# Capture what the editor sends a language server, then run the server.
#
#   scripts/capture-lsp.sh node /path/to/psl-fresh/<version>/lsp/server.js [args...]
#
# Every frame the client writes to the server's stdin is appended to
# $PSL_LSP_LOG (default /tmp/psl-lsp-input.log) and forwarded unchanged; the
# server's own output goes straight back to the client. Point the `lsp` entry in
# ~/.config/fresh/config.json at this script — command: this path, args: the
# server command and its flags — and the editor records the conversation.
#
# This exists because the client's behaviour is version-dependent and a claim
# about it is only worth the capture behind it: the README's statement that
# v0.5.13 sends didChange for full-sync servers rests on exactly this log.
#
# Then count the frames the client actually sent:
#
#   grep -c 'textDocument/didChange' /tmp/psl-lsp-input.log
#
# A patch of edits that shows didOpen but no didChange means the client is not
# telling the server about the buffer at all.
set -eu

LOG="${PSL_LSP_LOG:-/tmp/psl-lsp-input.log}"

if [ "$#" -eq 0 ]; then
    printf 'usage: %s <command> [args...]\n' "$0" >&2
    exit 2
fi

printf '\n=== capture %s: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"
tee -a "$LOG" | "$@"
