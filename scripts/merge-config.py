#!/usr/bin/python3
"""Merge the PSL and MUMPS entries into Fresh's config.json.

Fresh stores config as JSONC: it tolerates comments and trailing commas, and
rejects/unwraps them on save. A naive JSON round-trip would silently delete the
user's comments, so this strips them only for parsing and writes clean JSON back
after taking a timestamped backup.

Usage:
    merge-config.py <config.json> <install-root> [--no-lsp]

--no-lsp   Leave the language-server entry out, and remove ours if it is
           already there. The installer passes this when the Node on PATH
           cannot start the server, so a dead entry is never written.

Exit codes:
    0  merged (or already correct)
    2  usage error
    3  existing config is unparseable; nothing was written
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time

PSL_LANG = "profile scripting language"
MUMPS_LANG = "MUMPS"

# Fallbacks, used only when a pack manifest cannot be read. The authoritative
# list is the pack's own `fresh.grammar.extensions`, so the two can never drift.
DEFAULT_PSL_EXTENSIONS = ["PROC", "PSL", "psl", "BATCH", "TRIG", "TBL", "COL"]
DEFAULT_MUMPS_EXTENSIONS = ["m", "mac", "int", "mumps"]


PACKS = [
    ("psl", PSL_LANG, DEFAULT_PSL_EXTENSIONS),
    ("mumps", MUMPS_LANG, DEFAULT_MUMPS_EXTENSIONS),
]


def _node_accepts(node, flags):
    """True if this node binary accepts these flags.

    Feature detection, not a version parse: the permission model shipped in
    Node 20 as --experimental-permission and was renamed --permission in Node
    24, and patch releases have moved such flags before. Asking the binary is
    the only way to be sure it both parses the flag and starts under it.
    """
    try:
        return subprocess.run(
            [node, *flags, "-e", ""],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=20,
        ).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def sandbox_args(node, server_js):
    """Flags that confine the language server to reading its own install dir.

    The server receives document text over stdio (the editor reads the files),
    so it never needs to read the user's workspace. Confining it means that a
    flaw in the parser, or in a bundled dependency, cannot open a socket, spawn
    a shell, write anywhere, or read outside the install tree. Verified by
    lsp/test/perm-sandbox.js and lsp/test/perm-controls.js.

    Returns [] when the node on PATH has no permission model (Node < 20), in
    which case the server starts unsandboxed rather than not at all.
    """
    install_dir = os.path.dirname(os.path.abspath(server_js))
    for flag in ("--permission", "--experimental-permission"):
        if _node_accepts(node, [flag]):
            return [flag, f"--allow-fs-read={install_dir}"]
    return []


def grammar_extensions(install_root, pack, fallback):
    """Read `fresh.grammar.extensions` from a pack manifest.

    The manifest is the single source of truth for which file extensions a
    pack claims. Hardcoding a second copy here previously let the config pin
    fall behind the manifest (two PSL extensions were silently not mapped).
    """
    path = os.path.join(install_root, "packages", pack, "package.json")
    try:
        with open(path, encoding="utf-8") as fh:
            manifest = json.load(fh)
        exts = manifest["fresh"]["grammar"]["extensions"]
        if isinstance(exts, list) and exts and all(isinstance(e, str) and e for e in exts):
            return list(exts)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return list(fallback)


def strip_jsonc(text):
    """Return text with // and /* */ comments and trailing commas removed.

    String literals are preserved verbatim, including any comment-like text
    inside them.
    """
    out = []
    i = 0
    n = len(text)
    in_str = False
    escape = False

    while i < n:
        ch = text[i]

        if in_str:
            out.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            i += 1
            continue

        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
            continue

        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue

        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i += 2
            continue

        out.append(ch)
        i += 1

    joined = "".join(out)
    # Trailing commas before a closing brace or bracket.
    return re.sub(r",(\s*[}\]])", r"\1", joined)


def load_config(path):
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as fh:
        raw = fh.read()
    if not raw.strip():
        return {}
    return json.loads(strip_jsonc(raw))


def main(argv):
    flags = [a for a in argv[1:] if a.startswith("--")]
    positional = [a for a in argv[1:] if not a.startswith("--")]
    unknown = [f for f in flags if f != "--no-lsp"]
    if unknown or len(positional) != 2:
        sys.stderr.write(__doc__)
        return 2

    no_lsp = "--no-lsp" in flags
    config_path, install_root = positional
    server_js = os.path.join(install_root, "lsp", "server.js")

    try:
        config = load_config(config_path)
    except json.JSONDecodeError as exc:
        sys.stderr.write(
            f"error: {config_path} is not valid JSONC ({exc}).\n"
            "       Nothing was written. Fix the file, or move it aside and re-run.\n"
        )
        return 3

    if not isinstance(config, dict):
        sys.stderr.write(f"error: {config_path} does not contain a JSON object.\n")
        return 3

    changed = False

    # --- languages -----------------------------------------------------------
    languages = config.setdefault("languages", {})
    if not isinstance(languages, dict):
        sys.stderr.write(f"error: 'languages' in {config_path} is not an object.\n")
        return 3

    for pack, lang, fallback in PACKS:
        entry = languages.setdefault(lang, {})
        if not isinstance(entry, dict):
            sys.stderr.write(f"warning: languages[{lang!r}] is not an object; leaving it untouched.\n")
            continue
        if entry.get("grammar") != lang:
            entry["grammar"] = lang
            changed = True
        existing = entry.setdefault("extensions", [])
        if not isinstance(existing, list):
            sys.stderr.write(
                f"warning: languages[{lang!r}].extensions is not a list; leaving it untouched.\n"
            )
        else:
            for ext in grammar_extensions(install_root, pack, fallback):
                if ext not in existing:
                    existing.append(ext)
                    changed = True

    # --- lsp ----------------------------------------------------------------
    # Fresh stores `lsp.<language>` as an ARRAY of server definitions, so that
    # several servers can serve one language. Never replace the array wholesale:
    # the user may have other servers configured for PSL.
    if no_lsp:
        # The runtime cannot start the server, so our entry must not exist.
        # Remove only the entry we own; another server for PSL keeps its place.
        lsp = config.get("lsp")
        if isinstance(lsp, dict):
            existing = lsp.get(PSL_LANG)
            if isinstance(existing, list):
                kept = [
                    s
                    for s in existing
                    if not (isinstance(s, dict) and s.get("name") == "psl-lsp")
                ]
                if len(kept) != len(existing):
                    if kept:
                        lsp[PSL_LANG] = kept
                    else:
                        del lsp[PSL_LANG]
                    changed = True
    else:
        lsp = config.setdefault("lsp", {})
        if not isinstance(lsp, dict):
            sys.stderr.write(f"error: 'lsp' in {config_path} is not an object.\n")
            return 3
        servers = lsp.setdefault(PSL_LANG, [])
        # The server is confined to reading its own install tree. `node` on PATH
        # may predate the permission model, so this is detected rather than
        # assumed; an unsupported node yields no extra flags and an unconfined
        # server.
        confine = sandbox_args("node", server_js)
        if not confine:
            sys.stderr.write(
                "note: this node has no permission model (Node < 20); the language "
                "server will run unconfined.\n"
            )
        if not isinstance(servers, list):
            sys.stderr.write(
                f"warning: lsp[{PSL_LANG!r}] is not a list; leaving it untouched.\n"
            )
            servers = None
        else:
            wanted = {
                "command": "node",
                "args": [*confine, server_js, "--stdio"],
                "enabled": True,
                "name": "psl-lsp",
                "auto_start": True,
                "root_markers": [],
            }
            # Replace only our own entry, matched by name; append if absent.
            for idx, entry in enumerate(servers):
                if isinstance(entry, dict) and entry.get("name") == "psl-lsp":
                    if entry != wanted:
                        servers[idx] = wanted
                        changed = True
                    break
            else:
                servers.append(wanted)
                changed = True

    if not changed:
        print("config already correct; nothing to merge")
        return 0

    # Backup before overwriting, never after.
    if os.path.exists(config_path):
        stamp = time.strftime("%Y%m%dT%H%M%S")
        backup = f"{config_path}.bak-{stamp}"
        shutil.copy2(config_path, backup)
        print(f"backup: {backup}")

    os.makedirs(os.path.dirname(config_path) or ".", exist_ok=True)
    tmp = f"{config_path}.tmp-{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(config, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    os.replace(tmp, config_path)
    print(f"config:   {config_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
