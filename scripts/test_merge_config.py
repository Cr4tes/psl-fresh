#!/usr/bin/python3
"""Tests for scripts/merge-config.py.

The merger is the one component that edits a file the user owns, so its
failure modes are the expensive ones: destroying comments, clobbering a
neighbouring LSP entry, or writing a half-parsed file. Each of those is a
test here rather than an assumption in a commit message.

Run:  python3 scripts/test_merge_config.py
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
MERGER = os.path.join(HERE, "merge-config.py")

PSL_LANG = "profile scripting language"


def manifest_extensions(pack):
    path = os.path.join(ROOT, "packages", pack, "package.json")
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)["fresh"]["grammar"]["extensions"]


class MergerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="merge-test-")
        self.cfg = os.path.join(self.tmp, "config.json")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # -- helpers ----------------------------------------------------------

    def write(self, text):
        with open(self.cfg, "w", encoding="utf-8") as fh:
            fh.write(text)

    def read_json(self):
        with open(self.cfg, encoding="utf-8") as fh:
            return json.load(fh)

    def run_merger(self, *extra, install_root=None):
        proc = subprocess.run(
            [sys.executable, MERGER, self.cfg, install_root or self.tmp, *extra],
            capture_output=True,
            text=True,
        )
        return proc

    def backups(self):
        return [f for f in os.listdir(self.tmp) if ".bak-" in f]

    # -- behaviour --------------------------------------------------------

    def test_creates_config_when_absent(self):
        proc = self.run_merger()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        cfg = self.read_json()
        self.assertEqual(cfg["languages"][PSL_LANG]["grammar"], PSL_LANG)
        self.assertIn("lsp", cfg)
        # Nothing existed, so nothing should have been backed up.
        self.assertEqual(self.backups(), [])

    def test_lsp_entry_is_an_array_with_our_named_server(self):
        self.run_merger()
        servers = self.read_json()["lsp"][PSL_LANG]
        self.assertIsInstance(servers, list)
        ours = [s for s in servers if s["name"] == "psl-lsp"]
        self.assertEqual(len(ours), 1)
        # Sandbox flags may precede the script, so assert the script is present
        # in argv rather than fixed at index 0.
        self.assertTrue(
            any(a.endswith(os.path.join("lsp", "server.js")) for a in ours[0]["args"]),
            ours[0]["args"],
        )

    def test_preserves_foreign_lsp_server(self):
        """Another server for the same language must survive untouched."""
        foreign = {
            "name": "other-psl-server",
            "command": "some-server",
            "enabled": True,
            "args": ["--turbo"],
        }
        self.write(json.dumps({"lsp": {PSL_LANG: [foreign]}}))
        self.assertEqual(self.run_merger().returncode, 0)
        servers = self.read_json()["lsp"][PSL_LANG]
        self.assertEqual(len(servers), 2)
        self.assertIn(foreign, servers)

    def test_replaces_its_own_stale_entry_in_place(self):
        stale = {"name": "psl-lsp", "command": "node", "args": ["/old/path/server.js"]}
        foreign = {"name": "keep-me", "command": "x", "args": []}
        self.write(json.dumps({"lsp": {PSL_LANG: [stale, foreign]}}))
        self.assertEqual(self.run_merger().returncode, 0)
        servers = self.read_json()["lsp"][PSL_LANG]
        self.assertEqual(servers[0]["name"], "psl-lsp")
        self.assertTrue(
            any(a.endswith(os.path.join("lsp", "server.js")) for a in servers[0]["args"]),
            servers[0]["args"],
        )
        self.assertEqual(servers[1], foreign, "foreign server must keep its position")

    def test_is_idempotent(self):
        self.assertEqual(self.run_merger().returncode, 0)
        first = self.read_json()
        second_proc = self.run_merger()
        self.assertEqual(second_proc.returncode, 0)
        self.assertIn("already correct", second_proc.stdout)
        self.assertEqual(self.read_json(), first)
        # The config did not exist before the first run, so neither run has a
        # reason to back anything up: a no-op must not litter the directory.
        self.assertEqual(self.backups(), [])

    def test_strips_jsonc_comments_and_trailing_commas(self):
        self.write('{\n  // a comment\n  "theme": "dark", /* inline */\n}\n')
        proc = self.run_merger()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.read_json()["theme"], "dark")

    def test_lsp_entry_is_confined_when_node_supports_it(self):
        """The installed server entry must be sandboxed, not merely confined by trust.

        Node's permission model is feature-detected, so the assertion is
        conditional: on a node with no model the entry is unsandboxed and this
        test would be asserting something untrue. lsp/test/perm-controls.js is
        what proves the flags actually deny.
        """
        self.run_merger()
        args = self.read_json()["lsp"][PSL_LANG][0]["args"]

        def accepts(flag):
            return subprocess.run(
                ["node", flag, "-e", ""], capture_output=True
            ).returncode == 0

        if not accepts("--permission") and not accepts("--experimental-permission"):
            self.skipTest("node on PATH has no permission model")

        flags = [a for a in args if a.startswith("--permission")]
        self.assertTrue(flags, args)
        allow = [a for a in args if a.startswith("--allow-fs-read=")]
        self.assertTrue(allow, args)
        # The grant must be the install tree, not / or $HOME.
        for a in allow:
            path = a.split("=", 1)[1]
            self.assertNotEqual(path, "/")
            self.assertNotEqual(path, os.path.expanduser("~"))
            self.assertTrue(path.endswith("lsp"), path)

    def test_comment_like_text_inside_strings_survives(self):
        """A naive comment stripper would eat this value."""
        tricky = "http://example.com // not-a-comment /* nor this */"
        self.write(json.dumps({"note": tricky}))
        self.assertEqual(self.run_merger().returncode, 0)
        self.assertEqual(self.read_json()["note"], tricky)

    def test_refuses_invalid_json_and_writes_nothing(self):
        broken = '{"theme": "dark", oops}'
        self.write(broken)
        proc = self.run_merger()
        self.assertEqual(proc.returncode, 3)
        with open(self.cfg, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), broken, "must not modify a file it cannot parse")
        self.assertEqual(self.backups(), [])

    def test_backs_up_before_overwriting(self):
        self.write(json.dumps({"theme": "dark"}))
        self.assertEqual(self.run_merger().returncode, 0)
        names = self.backups()
        self.assertEqual(len(names), 1)
        with open(os.path.join(self.tmp, names[0]), encoding="utf-8") as fh:
            self.assertEqual(json.load(fh), {"theme": "dark"})

    def test_extensions_come_from_the_pack_manifests(self):
        """Guards against the config pin drifting behind the manifest."""
        # Point at the real repo root so the manifests are readable; this is
        # exactly the drift the test exists to catch.
        self.assertEqual(self.run_merger(install_root=ROOT).returncode, 0)
        cfg = self.read_json()
        for pack, lang in (("psl", PSL_LANG), ("mumps", "MUMPS")):
            expected = manifest_extensions(pack)
            got = cfg["languages"][lang]["extensions"]
            self.assertEqual(
                sorted(got),
                sorted(expected),
                f"{lang} extensions must match packages/{pack}/package.json",
            )

    def test_falls_back_when_manifests_are_unreadable(self):
        """A missing install tree must still produce a usable config."""
        self.assertEqual(self.run_merger(install_root=self.tmp).returncode, 0)
        cfg = self.read_json()
        self.assertIn("PROC", cfg["languages"][PSL_LANG]["extensions"])
        self.assertIn("m", cfg["languages"]["MUMPS"]["extensions"])
    def test_usage_error_without_arguments(self):
        proc = subprocess.run([sys.executable, MERGER], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 2)

    def test_unknown_flag_is_a_usage_error_and_writes_nothing(self):
        original = json.dumps({"theme": "dark"})
        self.write(original)
        proc = self.run_merger("--frobnicate")
        self.assertEqual(proc.returncode, 2, proc.stderr)
        with open(self.cfg, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), original)
        self.assertEqual(self.backups(), [])

    def test_no_lsp_writes_no_server_entry(self):
        """When the runtime cannot start the server, a dead entry is worse than none."""
        proc = self.run_merger("--no-lsp")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        cfg = self.read_json()
        self.assertEqual(cfg["languages"][PSL_LANG]["grammar"], PSL_LANG)
        self.assertNotIn(PSL_LANG, cfg.get("lsp", {}))

    def test_no_lsp_removes_its_own_previous_entry(self):
        """Re-running with --no-lsp must clean up after an earlier install."""
        stale = {"name": "psl-lsp", "command": "node", "args": ["/old/server.js"]}
        foreign = {"name": "keep-me", "command": "x", "args": []}
        self.write(json.dumps({"lsp": {PSL_LANG: [stale, foreign]}}))
        self.assertEqual(self.run_merger("--no-lsp").returncode, 0)
        servers = self.read_json()["lsp"][PSL_LANG]
        self.assertEqual(servers, [foreign], "foreign server must survive")

    def test_no_lsp_drops_the_language_key_when_nothing_is_left(self):
        stale = {"name": "psl-lsp", "command": "node", "args": []}
        self.write(json.dumps({"lsp": {PSL_LANG: [stale]}}))
        self.assertEqual(self.run_merger("--no-lsp").returncode, 0)
        self.assertNotIn(PSL_LANG, self.read_json().get("lsp", {}))

    def test_non_object_config_is_rejected(self):
        self.write("[1, 2, 3]")
        proc = self.run_merger()
        self.assertEqual(proc.returncode, 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
