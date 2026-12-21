#!/usr/bin/python3
"""End-to-end tests for install.sh.

The installer is the thing users actually run, and `curl | sh` gives them no
opportunity to inspect it after the fact. So it is tested against a real
release-shaped tarball served from a file:// URL, with every path redirected
into a temporary directory:

  * a clean install produces the expected tree, packs and config
  * the checksum is actually enforced
  * a corrupt archive is refused
  * PSL_FRESH_NO_LSP skips the server
  * re-running is a no-op unless forced
  * an existing config's foreign entries survive

Run:  python3 scripts/test_install.sh.py
      (or: python3 -m unittest discover -s scripts -p 'test_*.py')
"""

import hashlib
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
INSTALLER = os.path.join(ROOT, "install.sh")
VERSION = "0.0.0-test"


def tarball_tree():
    """The file set the release workflow puts in the tarball."""
    return [
        "packages",
        "lsp",
        "install.sh",
        "README.md",
        "LICENSE",
        "scripts/merge-config.py",
    ]


class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="install-test-")
        self.rel = os.path.join(self.tmp, "rel")
        self.stage = os.path.join(self.tmp, "stage")
        os.makedirs(self.rel)
        os.makedirs(os.path.join(self.stage, "psl-fresh"))

        root = os.path.join(self.stage, "psl-fresh")
        for rel in tarball_tree():
            src = os.path.join(ROOT, rel)
            dst = os.path.join(root, rel)
            if os.path.isdir(src):
                shutil.copytree(src, dst)
            else:
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)
        with open(os.path.join(root, "VERSION"), "w", encoding="utf-8") as fh:
            fh.write(VERSION + "\n")

        self.tarball = os.path.join(self.rel, "psl-fresh.tar.gz")
        with tarfile.open(self.tarball, "w:gz") as tf:
            tf.add(root, arcname="psl-fresh")
        self._write_checksum()

        self.prefix = os.path.join(self.tmp, "home", "share", "psl-fresh")
        self.config = os.path.join(self.tmp, "cfg", "fresh")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_checksum(self, value=None):
        if value is None:
            h = hashlib.sha256()
            with open(self.tarball, "rb") as fh:
                for chunk in iter(lambda: fh.read(65536), b""):
                    h.update(chunk)
            value = h.hexdigest()
        with open(self.tarball + ".sha256", "w", encoding="utf-8") as fh:
            fh.write(f"{value}  psl-fresh.tar.gz\n")

    def run_installer(self, **overrides):
        env = dict(os.environ)
        env.update(
            {
                "PSL_FRESH_BASE_URL": f"file://{self.rel}",
                "PSL_FRESH_PREFIX": self.prefix,
                "PSL_FRESH_CONFIG_DIR": self.config,
                "PSL_FRESH_VERSION": VERSION,
            }
        )
        env.update({k: str(v) for k, v in overrides.items()})
        return subprocess.run(
            ["sh", INSTALLER], capture_output=True, text=True, env=env
        )

    def installed(self):
        return os.path.join(self.prefix, VERSION)

    def read_config(self):
        with open(os.path.join(self.config, "config.json"), encoding="utf-8") as fh:
            return json.load(fh)

    # -- tests ------------------------------------------------------------

    def test_clean_install(self):
        proc = self.run_installer()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        root = self.installed()
        self.assertTrue(os.path.isdir(root))
        self.assertTrue(os.path.isfile(os.path.join(root, "lsp", "server.js")))
        for pack in ("psl", "mumps"):
            self.assertTrue(
                os.path.isfile(os.path.join(self.config, "languages", "packages", pack, "package.json")),
                f"{pack} pack not copied into the config dir",
            )
        cfg = self.read_config()
        self.assertIn("languages", cfg)
        self.assertIn("lsp", cfg)
        self.assertIsInstance(cfg["lsp"]["profile scripting language"], list)

    def test_config_line_is_printed_once(self):
        """Both the installer and merge-config.py used to announce the config.

        That printed the same line twice, which reads like two separate config
        writes. Only the merger should announce, so a quiet shell path cannot
        hide the real message and the success path cannot duplicate it.
        """
        proc = self.run_installer()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        lines = [ln for ln in proc.stdout.splitlines() if ln.startswith("config:")]
        self.assertEqual(len(lines), 1, f"config announced {len(lines)} times: {lines}")

    def test_writes_install_receipt(self):
        self.assertEqual(self.run_installer().returncode, 0)
        path = os.path.join(self.prefix, "install-receipt.json")
        self.assertTrue(os.path.isfile(path), "no install receipt written")
        with open(path, encoding="utf-8") as fh:
            receipt = json.load(fh)
        self.assertEqual(receipt["version"], VERSION)
        self.assertIn("installed_at", receipt)

    def test_rejects_checksum_mismatch(self):
        self._write_checksum("0" * 64)
        proc = self.run_installer()
        self.assertNotEqual(proc.returncode, 0, "a bad checksum must fail the install")
        self.assertIn("checksum", (proc.stdout + proc.stderr).lower())
        self.assertFalse(
            os.path.isdir(self.installed()), "nothing should be installed on a bad checksum"
        )

    def test_rejects_corrupt_archive(self):
        with open(self.tarball, "wb") as fh:
            fh.write(b"this is not a gzip stream")
        self._write_checksum()  # checksum matches the corrupt bytes
        proc = self.run_installer()
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse(os.path.isdir(self.installed()))

    def test_no_lsp_skips_the_server(self):
        proc = self.run_installer(PSL_FRESH_NO_LSP="1")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("skipped", proc.stdout)
        # The LSP config entry is still merged (the installer only skips the
        # Node check), but the message must be honest about it.
        self.assertNotIn("enabled (node", proc.stdout)

    def test_warns_when_node_is_below_the_documented_floor(self):
        """The floor is enforced at install time, not just promised in docs.

        Below Node 20 there is no permission model, so the installed server is
        unconfined. That is a security-relevant difference the user must be
        told about, not a silent degrade.
        """
        fakebin = os.path.join(self.tmp, "fakebin")
        os.makedirs(fakebin)
        stub = os.path.join(fakebin, "node")
        with open(stub, "w", encoding="utf-8") as fh:
            fh.write("#!/bin/sh\necho v18.20.4\n")
        os.chmod(stub, 0o755)

        proc = self.run_installer(
            PATH=fakebin + os.pathsep + os.environ.get("PATH", "")
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("v18.20.4", proc.stdout)
        self.assertIn("older than 22", proc.stdout)
        self.assertIn("WITHOUT", proc.stdout)

    def test_does_not_warn_on_a_supported_node(self):
        """Both directions: a modern Node must stay quiet about the floor."""
        fakebin = os.path.join(self.tmp, "fakebin")
        os.makedirs(fakebin)
        stub = os.path.join(fakebin, "node")
        with open(stub, "w", encoding="utf-8") as fh:
            fh.write("#!/bin/sh\necho v22.11.0\n")
        os.chmod(stub, 0o755)

        proc = self.run_installer(
            PATH=fakebin + os.pathsep + os.environ.get("PATH", "")
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("enabled (node v22.11.0)", proc.stdout)
        self.assertNotIn("older than 22", proc.stdout)

    def test_second_run_is_a_noop_without_force(self):
        self.assertEqual(self.run_installer().returncode, 0)
        second = self.run_installer()
        self.assertEqual(second.returncode, 0)
        self.assertIn("already installed", second.stdout)

    def test_force_reinstalls(self):
        self.assertEqual(self.run_installer().returncode, 0)
        forced = self.run_installer(PSL_FRESH_FORCE="1")
        self.assertEqual(forced.returncode, 0)
        self.assertIn("installed:", forced.stdout)

    def test_preserves_existing_config_entries(self):
        os.makedirs(self.config, exist_ok=True)
        original = {
            "theme": "builtin://light",
            "lsp": {
                "python": [{"name": "pylsp", "command": "pylsp", "args": []}],
            },
            "languages": {"python": {"extensions": ["py"]}},
        }
        with open(os.path.join(self.config, "config.json"), "w", encoding="utf-8") as fh:
            json.dump(original, fh)

        self.assertEqual(self.run_installer().returncode, 0)
        cfg = self.read_config()
        self.assertEqual(cfg["theme"], "builtin://light", "unrelated settings must survive")
        self.assertEqual(cfg["languages"]["python"], {"extensions": ["py"]})
        self.assertEqual(cfg["lsp"]["python"][0]["name"], "pylsp")
        self.assertIn("profile scripting language", cfg["lsp"])

    def test_refuses_unparseable_config(self):
        os.makedirs(self.config, exist_ok=True)
        broken = '{"theme": "dark", oops}'
        with open(os.path.join(self.config, "config.json"), "w", encoding="utf-8") as fh:
            fh.write(broken)
        proc = self.run_installer()
        self.assertNotEqual(proc.returncode, 0, "must not proceed with a broken config")
        with open(os.path.join(self.config, "config.json"), encoding="utf-8") as fh:
            self.assertEqual(fh.read(), broken, "the user's file must be untouched")

    def test_missing_release_fails_clearly(self):
        os.remove(self.tarball)
        proc = self.run_installer()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("download failed", proc.stdout + proc.stderr)

    def test_installer_is_posix_sh(self):
        """The shebang must be sh, not bash: `curl | sh` runs whatever sh is."""
        with open(INSTALLER, encoding="utf-8") as fh:
            first = fh.readline().strip()
        self.assertEqual(first, "#!/bin/sh")
        proc = subprocess.run(["sh", "-n", INSTALLER], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_installer_uses_no_bashisms(self):
        """Grep for constructs that would silently break under dash."""
        with open(INSTALLER, encoding="utf-8") as fh:
            text = fh.read()
        for needle in ("[[", "function ", "local ", "pipefail", "${BASH_SOURCE"):
            self.assertNotIn(needle, text, f"bash-ism {needle!r} found in a POSIX sh script")


if __name__ == "__main__":
    unittest.main(verbosity=2)
