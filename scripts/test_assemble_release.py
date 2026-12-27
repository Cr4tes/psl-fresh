#!/usr/bin/python3
"""Tests for scripts/assemble-release.sh.

The release artifact is what colleagues will actually download, so what is
*inside* it matters as much as whether it builds. These tests assert the
positive (everything needed is present) and the negative (test files, dev
tooling and repository metadata are not shipped).

Run:  python3 scripts/test_assemble_release.py
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SCRIPT = os.path.join(HERE, "assemble-release.sh")
VERSION = "1.2.3-test"

REQUIRED = [
    "psl-fresh/VERSION",
    "psl-fresh/install.sh",
    "psl-fresh/README.md",
    "psl-fresh/LICENSE",
    "psl-fresh/scripts/merge-config.py",
    "psl-fresh/lsp/server.js",
    "psl-fresh/lsp/package.json",
    "psl-fresh/packages/psl/package.json",
    "psl-fresh/packages/psl/grammars/psl.sublime-syntax",
    "psl-fresh/packages/mumps/package.json",
    "psl-fresh/packages/mumps/grammars/mumps.sublime-syntax",
]

FORBIDDEN_PREFIXES = [
    "psl-fresh/.git",
    "psl-fresh/.github",
    "psl-fresh/lsp/test",
    "psl-fresh/lsp/scripts",
    "psl-fresh/lsp/validate-manifest.js",
    "psl-fresh/scripts/test_",
    "psl-fresh/packages/test_",
    "psl-fresh/__pycache__",
]

# ajv and its transitive closure are a devDependency of validate-manifest.js,
# a maintainer tool that is never shipped and never run at install time. The
# release workflow installs with plain `npm ci`, so they are present in the
# checkout; copying node_modules wholesale shipped ~3 MB of unreachable code in
# every tarball until assemble-release.sh started pruning them. Guard it here so
# the optimisation cannot silently regress.
PRUNED_DEV_PACKAGES = [
    "ajv",
    "ajv-formats",
    "fast-deep-equal",
    "fast-uri",
    "json-schema-traverse",
    "require-from-string",
]

# What the language server actually loads at runtime. Pruning must never touch
# these, so the release test asserts both directions.
RUNTIME_PACKAGES = [
    "fs-extra",
    "minimatch",
    "@profile-psl/psl-parser",
    "@profile-psl/psl-linter",
]


class AssembleReleaseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="assemble-test-")
        cls.out = os.path.join(cls.tmp, "out")

        # assemble-release.sh requires lsp/node_modules; build a fake one so the
        # test does not depend on the developer having run npm ci.
        cls.root = os.path.join(cls.tmp, "repo")
        shutil.copytree(
            ROOT,
            cls.root,
            ignore=shutil.ignore_patterns(".git", "node_modules", "build", "__pycache__"),
        )
        os.makedirs(os.path.join(cls.root, "lsp", "node_modules", "stub"), exist_ok=True)
        with open(os.path.join(cls.root, "lsp", "node_modules", "stub", "package.json"), "w") as fh:
            fh.write('{"name":"stub","version":"1.0.0","license":"MIT"}')

        # The pruning assertions need both sides present in the fake tree:
        # runtime packages that MUST survive and dev packages that MUST be
        # dropped. Otherwise "nothing was pruned" and "everything was pruned"
        # would look identical to the test.
        for pkg in RUNTIME_PACKAGES + PRUNED_DEV_PACKAGES:
            d = os.path.join(cls.root, "lsp", "node_modules", pkg)
            os.makedirs(d, exist_ok=True)
            with open(os.path.join(d, "package.json"), "w") as fh:
                fh.write('{"name":"%s","version":"1.0.0","license":"MIT"}' % pkg)
            # Licence files must travel with the code, so the fixture needs one
            # per package the way a real install has one.
            with open(os.path.join(d, "LICENSE"), "w") as fh:
                fh.write("fixture license for %s\n" % pkg)

        cls.proc = subprocess.run(
            ["sh", SCRIPT, cls.root, VERSION, cls.out], capture_output=True, text=True
        )
        cls.tarball = os.path.join(cls.out, "psl-fresh.tar.gz")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def members(self):
        with tarfile.open(self.tarball) as tf:
            return tf.getnames()

    def test_script_succeeds(self):
        self.assertEqual(self.proc.returncode, 0, self.proc.stdout + self.proc.stderr)

    def test_produces_tarball_and_checksum(self):
        self.assertTrue(os.path.isfile(self.tarball), "no tarball produced")
        self.assertTrue(os.path.isfile(self.tarball + ".sha256"), "no checksum produced")

    def test_checksum_matches_the_artifact(self):
        with open(self.tarball + ".sha256", encoding="utf-8") as fh:
            line = fh.readline().strip()
        recorded = line.split()[0]
        h = hashlib.sha256()
        with open(self.tarball, "rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                h.update(chunk)
        self.assertEqual(recorded, h.hexdigest(), "checksum file does not match the tarball")

    def test_contains_everything_the_installer_needs(self):
        names = set(self.members())
        for required in REQUIRED:
            self.assertIn(required, names, f"release is missing {required}")

    def test_does_not_ship_tests_or_dev_tooling(self):
        names = self.members()
        for forbidden in FORBIDDEN_PREFIXES:
            leaked = [n for n in names if n.startswith(forbidden)]
            self.assertEqual(leaked, [], f"release leaked {forbidden}: {leaked[:3]}")

    def test_does_not_ship_git_metadata(self):
        leaked = [n for n in self.members() if "/.git" in n or n.startswith("psl-fresh/.git")]
        self.assertEqual(leaked, [], "release contains git metadata")

    def test_does_not_ship_dev_only_dependencies(self):
        """The runtime closure is fs-extra, minimatch and @profile-psl only."""
        names = self.members()
        for pkg in PRUNED_DEV_PACKAGES:
            leaked = [
                n for n in names
                if n.startswith(f"psl-fresh/lsp/node_modules/{pkg}/")
                or n == f"psl-fresh/lsp/node_modules/{pkg}"
            ]
            self.assertEqual(leaked, [], f"release leaked dev dependency {pkg}")

    def test_ships_the_runtime_dependencies(self):
        """Pruning must not have removed something the server actually loads."""
        names = self.members()
        for pkg in RUNTIME_PACKAGES:
            present = [n for n in names if n.startswith(f"psl-fresh/lsp/node_modules/{pkg}/")]
            self.assertTrue(present, f"runtime dependency {pkg} is missing from the release")

    def test_does_not_ship_python_bytecode(self):
        leaked = [n for n in self.members() if "__pycache__" in n or n.endswith(".pyc")]
        self.assertEqual(leaked, [], "release contains Python bytecode caches")

    def test_version_file_matches_the_requested_version(self):
        with tarfile.open(self.tarball) as tf:
            fh = tf.extractfile("psl-fresh/VERSION")
            self.assertIsNotNone(fh)
            self.assertEqual(fh.read().decode().strip(), VERSION)

    def test_manifests_carry_the_release_version(self):
        """Three manifests ship one fact, and the build must write all three.

        VERSION comes from the tag. Fresh displays each pack's package.json
        version and npm reports lsp/package.json, so a release cut without
        editing every manifest ships a version nobody chose. Stamped from the
        tag at assembly time, the copies cannot disagree.
        """
        for rel in (
            "packages/psl/package.json",
            "packages/mumps/package.json",
            "lsp/package.json",
        ):
            path = os.path.join(self.out, "psl-fresh", rel)
            with open(path, encoding="utf-8") as fh:
                manifest = json.load(fh)
            self.assertEqual(manifest["version"], VERSION, "%s was not stamped" % rel)
            self.assertTrue(manifest.get("name"), "%s lost its name" % rel)

    def test_source_manifests_keep_their_development_version(self):
        """The stamp belongs to the artifact; assembly must not edit the tree."""
        with open(os.path.join(self.root, "packages/psl/package.json"), encoding="utf-8") as fh:
            self.assertNotEqual(
                json.load(fh)["version"],
                VERSION,
                "assembly rewrote the source manifest instead of the staged copy",
            )

    def test_installer_in_the_tarball_is_executable_sh(self):
        with tarfile.open(self.tarball) as tf:
            member = tf.getmember("psl-fresh/install.sh")
            fh = tf.extractfile(member)
            first = fh.read().decode().splitlines()[0]
        self.assertEqual(first, "#!/bin/sh")

    def test_bundled_dependencies_ship_their_licences(self):
        """The tarball is a redistribution, so notice files must travel."""
        nm = os.path.join(self.out, "psl-fresh", "lsp", "node_modules")
        if not os.path.isdir(nm):
            self.skipTest("no node_modules staged")
        # Every real package in the release comes from the installed tree; this
        # test only guards the ones the stub does not stand in for.
        missing = []
        for entry in os.listdir(nm):
            base = os.path.join(nm, entry)
            if not os.path.isfile(os.path.join(base, "package.json")):
                continue
            names = {f.lower() for f in os.listdir(base)}
            if not any(n.startswith(("license", "licence", "copying")) for n in names):
                missing.append(entry)
        self.assertEqual([m for m in missing if m != "stub"], [])

    def test_missing_node_modules_fails_loudly(self):
        root = os.path.join(self.tmp, "repo-nonm")
        shutil.copytree(
            ROOT,
            root,
            ignore=shutil.ignore_patterns(".git", "node_modules", "build", "__pycache__"),
        )
        proc = subprocess.run(
            ["sh", SCRIPT, root, VERSION, os.path.join(self.tmp, "out-nonm")],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("node_modules", proc.stderr)

    def test_rejects_a_directory_that_is_not_the_repo(self):
        bogus = os.path.join(self.tmp, "bogus")
        os.makedirs(bogus, exist_ok=True)
        proc = subprocess.run(
            ["sh", SCRIPT, bogus, VERSION, os.path.join(self.tmp, "out-bogus")],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)

    def test_usage_error_with_no_arguments(self):
        proc = subprocess.run(["sh", SCRIPT], capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
