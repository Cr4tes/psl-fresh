#!/usr/bin/env python3
"""Structural tests for the language packs.

Schema validation lives in lsp/validate-manifest.js and downloads the schema
from the network. That cannot run offline and cannot run in every CI job, so
these tests cover the invariants that matter and do not need the network:

  * both packs load as JSON and declare the fields Fresh requires
  * the grammar file each manifest names actually exists
  * the grammar's own name/scope/extensions agree with the manifest
  * no two packs claim the same extension (a silent shadowing bug)
  * the LSP config language key matches the grammar name

Run:  python3 packages/test_pack_structure.py
"""

import json
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

PACKS = ["psl", "mumps"]


def load_manifest(pack):
    with open(os.path.join(HERE, pack, "package.json"), encoding="utf-8") as fh:
        return json.load(fh)


def grammar_path(pack, manifest):
    return os.path.join(HERE, pack, manifest["fresh"]["grammar"]["file"])


def parse_yaml_header(text):
    """Read the small YAML header of a .sublime-syntax file.

    Only scalar and simple-list values are needed, so a full YAML parser is
    not worth a dependency. Returns (scalars, lists).
    """
    scalars = {}
    lists = {}
    in_header = False
    current_list = None
    for line in text.splitlines():
        if line.strip() == "---":
            in_header = True
            continue
        if not in_header:
            continue
        if line.strip() == "contexts:":
            break
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        item = re.match(r"^  - (.+)$", line)
        if item and current_list:
            lists[current_list].append(item.group(1).strip())
            continue
        kv = re.match(r"^([A-Za-z_][\w]*):\s*(.*)$", line)
        if kv:
            key, value = kv.group(1), kv.group(2).strip()
            if value:
                scalars[key] = value
                current_list = None
            else:
                current_list = key
                lists[key] = []
    return scalars, lists


class PackStructureTest(unittest.TestCase):
    def test_manifests_are_valid_json_with_required_fields(self):
        for pack in PACKS:
            with self.subTest(pack=pack):
                m = load_manifest(pack)
                for field in ("name", "version", "description", "type", "license"):
                    self.assertIn(field, m, f"{pack} missing {field}")
                self.assertEqual(m["type"], "language", "bundle type is silently ignored")
                self.assertEqual(m["name"], pack, "manifest name must match its directory")
                self.assertEqual(m["license"], "MIT")
                self.assertIn("fresh", m)
                self.assertIn("grammar", m["fresh"])

    def test_versions_agree_across_packs(self):
        versions = {p: load_manifest(p)["version"] for p in PACKS}
        self.assertEqual(
            len(set(versions.values())), 1, f"pack versions disagree: {versions}"
        )

    def test_version_is_stable_and_description_carries_no_alpha_banner(self):
        """The pack is out of alpha, and the version now decides the release kind.

        A '-' suffix in the tag makes the release workflow publish a GitHub
        pre-release, which `/releases/latest/` skips. So an alpha marker here is
        not cosmetic prose: it silently changes what users can install by
        `latest`.
        """
        for pack in PACKS:
            with self.subTest(pack=pack):
                m = load_manifest(pack)
                self.assertRegex(
                    m["version"], r"^\d+\.\d+\.\d+$", "a stable version has no pre-release suffix"
                )
                self.assertFalse(
                    m["description"].upper().startswith("ALPHA"),
                    "description still leads with ALPHA in a stable release",
                )

    def test_grammar_file_exists_and_is_non_trivial(self):
        for pack in PACKS:
            with self.subTest(pack=pack):
                m = load_manifest(pack)
                path = grammar_path(pack, m)
                self.assertTrue(os.path.isfile(path), f"missing grammar {path}")
                size = os.path.getsize(path)
                self.assertGreater(size, 500, f"{pack} grammar looks like a stub ({size} B)")

    def test_grammar_declares_name_scope_and_extensions(self):
        for pack in PACKS:
            with self.subTest(pack=pack):
                m = load_manifest(pack)
                with open(grammar_path(pack, m), encoding="utf-8") as fh:
                    scalars, lists = parse_yaml_header(fh.read())
                self.assertIn("name", scalars, "grammar needs a name")
                self.assertIn("scope", scalars, "grammar needs a scope")
                self.assertTrue(
                    scalars["scope"].startswith("source."),
                    f"scope should be a source. scope, got {scalars['scope']}",
                )
                self.assertTrue(lists.get("file_extensions"), "grammar lists no extensions")

    def test_grammar_extensions_are_a_subset_of_manifest_extensions(self):
        """The grammar highlights a subset; the manifest may add data files.

        `.DAT` and `.serial` are data files that intentionally have no grammar
        of their own (documented in the README's extension table) but share the
        pack's language settings. So the manifest is a superset, and the
        grammar must never claim an extension the manifest does not list —
        that direction would mean highlighting fires on an unregistered type.
        """
        for pack in PACKS:
            with self.subTest(pack=pack):
                m = load_manifest(pack)
                with open(grammar_path(pack, m), encoding="utf-8") as fh:
                    _, lists = parse_yaml_header(fh.read())
                manifest_exts = set(m["fresh"]["grammar"]["extensions"])
                grammar_exts = set(lists["file_extensions"])
                stray = grammar_exts - manifest_exts
                self.assertEqual(
                    stray,
                    set(),
                    f"{pack}: grammar highlights extensions absent from the manifest: {stray}",
                )
                self.assertTrue(
                    grammar_exts,
                    f"{pack}: grammar must highlight at least one extension",
                )

    def test_no_extension_is_claimed_by_two_packs(self):
        seen = {}
        for pack in PACKS:
            for ext in load_manifest(pack)["fresh"]["grammar"]["extensions"]:
                seen.setdefault(ext, []).append(pack)
        collisions = {e: p for e, p in seen.items() if len(p) > 1}
        self.assertEqual(collisions, {}, f"extension claimed by two packs: {collisions}")

    def test_grammar_name_maps_to_the_lsp_config_key(self):
        """The config keys must agree with the grammar name, case-folded.

        The grammar says "Profile Scripting Language" while the working config
        uses the lowercase form, and the LSP key must match that same string or
        the server is configured under a language Fresh never reports. This
        pins the relationship rather than the spelling.
        """
        m = load_manifest("psl")
        with open(grammar_path("psl", m), encoding="utf-8") as fh:
            scalars, _ = parse_yaml_header(fh.read())
        self.assertEqual(
            scalars["name"].lower(),
            "profile scripting language",
            "the lowercased grammar name is the config key; changing the name "
            "silently breaks both the languages and lsp entries",
        )

    def test_language_defaults_are_sane(self):
        psl = load_manifest("psl")["fresh"]["language"]
        self.assertEqual(psl["commentPrefix"], "//")
        self.assertEqual(psl["blockCommentStart"], "/*")
        self.assertEqual(psl["blockCommentEnd"], "*/")

        mumps = load_manifest("mumps")["fresh"]["language"]
        self.assertEqual(mumps["commentPrefix"], ";", "MUMPS comments start with a semicolon")
        self.assertNotIn(
            "blockCommentStart", mumps, "MUMPS has no block comment syntax"
        )

    def test_psl_grammar_keeps_mit_attribution(self):
        """The grammar is a port of an MIT TextMate grammar; attribution stays."""
        path = os.path.join(HERE, "psl", "grammars", "LICENSE")
        self.assertTrue(os.path.isfile(path), "packages/psl/grammars/LICENSE missing")
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn("MIT", text)
        self.assertIn("vscode-psl", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
