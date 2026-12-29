#!/usr/bin/python3
"""Repository hygiene tests.

These guard the classes of mistake that are invisible in a diff but expensive
in public: shipping a tarball whose headline install command 404s, bundling a
dependency whose licence nobody checked, or committing a mutated
`node_modules/` that makes the lockfile a lie.

Run:  python3 scripts/test_repo_hygiene.py
"""

import json
import os
import re
import subprocess
import unittest


def indented_block(text, key):
    """Return the stripped lines of a `key: |` block, or None if absent."""
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if line.strip() == key + ": |":
            base = len(line) - len(line.lstrip())
            block = []
            for nxt in lines[i + 1:]:
                if not nxt.strip():
                    continue
                if len(nxt) - len(nxt.lstrip()) <= base:
                    break
                block.append(nxt.strip())
            return block
    return None

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# Licence identifiers that are safe to redistribute in a binary-ish artifact.
PERMISSIVE = {"MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "BlueOak-1.0.0", "0BSD"}
COPYLEFT = {"GPL-2.0", "GPL-3.0", "AGPL-3.0", "LGPL-2.1", "LGPL-3.0", "MPL-2.0", "SSPL-1.0"}


def read(path):
    with open(os.path.join(ROOT, path), encoding="utf-8") as fh:
        return fh.read()


class RepoHygieneTest(unittest.TestCase):
    def test_node_modules_is_not_tracked(self):
        proc = subprocess.run(
            ["git", "ls-files"], cwd=ROOT, capture_output=True, text=True
        )
        if proc.returncode != 0:
            self.skipTest("not a git checkout")
        tracked = [f for f in proc.stdout.splitlines() if "node_modules/" in f]
        if tracked:
            # A committed node_modules breaks `npm ci` and misrepresents the
            # tree, which is mutated post-install by fix-linter-esm.js.
            self.fail(f"node_modules is tracked ({len(tracked)} files), e.g. {tracked[:3]}")

    def test_python_bytecode_is_not_tracked(self):
        """Stray .pyc files are build noise and must never reach the repo."""
        proc = subprocess.run(
            ["git", "ls-files"], cwd=ROOT, capture_output=True, text=True
        )
        if proc.returncode != 0:
            self.skipTest("not a git checkout")
        tracked = [
            f
            for f in proc.stdout.splitlines()
            if "__pycache__/" in f or f.endswith((".pyc", ".pyo"))
        ]
        self.assertEqual(
            tracked, [], f"Python bytecode is tracked, e.g. {tracked[:3]}"
        )

    def test_python_bytecode_is_gitignored(self):
        """A .gitignore rule stops the noise coming back."""
        check = subprocess.run(
            ["git", "check-ignore", "-q", "scripts/__pycache__/x.pyc"],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        if check.returncode == 128:
            self.skipTest("not a git checkout")
        self.assertEqual(
            check.returncode, 0, "__pycache__ is not gitignored"
        )

    def test_lockfile_exists_and_is_not_ignored(self):
        """npm ci in CI requires the lockfile to be committable."""
        path = os.path.join(ROOT, "lsp", "package-lock.json")
        self.assertTrue(os.path.isfile(path), "lsp/package-lock.json must exist for npm ci")
        proc = subprocess.run(
            ["git", "check-ignore", "-q", "lsp/package-lock.json"],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        if proc.returncode == 128:
            self.skipTest("not a git checkout")
        self.assertNotEqual(
            proc.returncode, 0, "lsp/package-lock.json is gitignored; npm ci cannot work in CI"
        )

    def test_latest_install_url_is_never_the_only_command(self):
        """`latest` may be offered, but only after a pinned URL — never alone.

        Before the first stable release, `/releases/latest/` 404s, so advertising
        it was a bug in itself. It works now, and a reader may reasonably want
        it; but the page must still say which version it describes, and the
        reproducible command has to come first. `/releases/latest/` also skips
        pre-releases, so it is not a substitute for pinning during a preview.
        """
        readme = read("README.md")
        pinned = re.search(
            r"^\s*curl [^\n]*releases/download/v\d+\.\d+\.\d+/install\.sh", readme, re.M
        )
        self.assertIsNotNone(pinned, "README has no pinned install command")

        latest = re.search(
            r"^\s*curl [^\n]*releases/latest/download/install\.sh", readme, re.M
        )
        if latest:
            self.assertLess(
                pinned.start(),
                latest.start(),
                "the pinned command must come before `latest`; a reader should meet "
                "the version this page documents first",
            )
            self.assertIn("PSL_FRESH_VERSION", readme, "no way documented to pin by hand")

        # Elsewhere — scripts, workflows, other docs — an advertised `latest`
        # command has no pinned companion, so keep those out entirely.
        offenders = []
        for dirpath, dirnames, filenames in os.walk(ROOT):
            dirnames[:] = [d for d in dirnames if d not in {".git", "node_modules", "build"}]
            for name in filenames:
                if not name.endswith((".md", ".sh", ".yml", ".yaml")):
                    continue
                path = os.path.join(dirpath, name)
                if os.path.relpath(path, ROOT) == "README.md":
                    continue
                try:
                    with open(path, encoding="utf-8") as fh:
                        text = fh.read()
                except (OSError, UnicodeDecodeError):
                    continue
                for match in re.finditer(r"releases/latest/download/[^\s`'\")]*", text):
                    line_start = text.rfind("\n", 0, match.start()) + 1
                    line = text[line_start : text.find("\n", match.start())]
                    # Explanatory mentions are fine; an advertised command is not.
                    if "curl" in line or "wget" in line:
                        offenders.append(f"{os.path.relpath(path, ROOT)}: {line.strip()}")
        self.assertEqual(
            offenders, [], "only README may offer `latest`, and only after a pinned URL"
        )

    def test_release_assets_match_installer_expectations(self):
        """The installer downloads these exact names; the workflow must ship them.

        Asserted on parsed YAML rather than substrings: a mangled `files` block
        can still contain every expected name while publishing nothing useful.
        """
        workflow = read(".github/workflows/release.yml")
        installer = read("install.sh")

        published = indented_block(workflow, "files")
        self.assertIsNotNone(published, "release workflow has no files: block")

        for asset in ("build/psl-fresh.tar.gz",
                      "build/psl-fresh.tar.gz.sha256",
                      "build/install.sh"):
            self.assertIn(
                asset,
                published,
                f"release does not publish {asset} as its own entry; "
                f"files block is {published}",
            )

        # A curl|sh installer is useless if the release page has no notes and no
        # install.sh asset, so both must be real fields rather than swallowed
        # into the files block.
        self.assertIn(
            "body_path:",
            workflow,
            "release notes are hardcoded prose; they must be composed from the version",
        )
        self.assertFalse(
            any("body:" in f or "tag_name:" in f or "prerelease:" in f for f in published),
            f"YAML keys leaked into the files block: {published}",
        )

        # The installer builds the checksum name from TARBALL, so assert on the
        # two halves it actually constructs rather than the joined string.
        self.assertIn('TARBALL="psl-fresh.tar.gz"', installer)
        self.assertIn('CHECKSUM="$TARBALL.sha256"', installer)
        self.assertIn("$CHECKSUM", installer, "installer must actually fetch the checksum")

        # install.sh is documented as a release asset; it must be downloadable
        # or every advertised curl command 404s.
        readme = read("README.md")
        shipped = {os.path.basename(p) for p in published}
        for url in re.findall(r"releases/download/[^\s`'\")]*install\.sh", readme):
            self.assertIn("install.sh", shipped,
                          f"README advertises {url} but the release ships no install.sh")

    def test_release_stamps_a_concrete_version_into_installer(self):
        """A shipped installer defaulting to "latest" 404s on a pre-release.

        GitHub's /releases/latest/ endpoint never resolves to a pre-release, so
        the published install.sh must default to a real version number. The
        workflow does that with sed; assert the step exists and is gated on
        success, and that it publishes the stamped copy rather than the repo's.
        """
        workflow = read(".github/workflows/release.yml")
        self.assertIn("PSL_FRESH_VERSION:-", workflow,
                      "workflow does not stamp a version into install.sh")
        self.assertIn("build/install.sh", workflow,
                      "workflow publishes the un-stamped repo copy of install.sh")

        published = indented_block(workflow, "files") or []
        self.assertIn("build/install.sh", published,
                      "release must publish the stamped installer")
        self.assertNotIn("install.sh", [p for p in published if "/" not in p],
                         "release publishes the raw repo install.sh, which still "
                         "defaults to latest and will 404 on a pre-release")

        installer = read("install.sh")
        self.assertIn('VERSION="${PSL_FRESH_VERSION:-latest}"', installer,
                      "the repo copy should still default to latest")

    def test_release_marks_prereleases_by_version_suffix(self):
        """A stable tag must publish as a stable release.

        `prerelease: true` was hardcoded, so a tag without a suffix would still
        have been hidden from /releases/latest/, and the `(alpha)` name and body
        would have misdescribed it. The rule is: a '-' suffix means pre-release.
        """
        workflow = read(".github/workflows/release.yml")
        self.assertIn(
            "prerelease: ${{ contains(steps.ver.outputs.version, '-') }}",
            workflow,
            "prerelease flag is not derived from the version suffix",
        )
        self.assertNotIn("prerelease: true", workflow, "prerelease is hardcoded")
        self.assertNotIn("(alpha)", workflow, "release name hardcodes alpha")
        # The composed notes must still carry the headline install command, or
        # the release page becomes a dead end.
        self.assertIn("releases/download", workflow, "release notes drop the install command")

    def test_release_checks_out_the_tag_not_the_branch(self):
        """A dispatched release must build the tagged commit, not branch HEAD.

        workflow_dispatch checks out the default branch unless a ref is given.
        Without pinning, a release could publish assets that correspond to no
        tagged source while the release page claims they do, and a typo'd
        version would silently create a tag at branch HEAD.
        """
        workflow = read(".github/workflows/release.yml")
        self.assertIn(
            "ref: v${{ steps.ver.outputs.version }}",
            workflow,
            "release checkout is not pinned to the release tag; a dispatched "
            "run would publish whatever the default branch happens to point at",
        )

        # The version must be resolved before the pinned checkout, otherwise
        # the ref expression has nothing to interpolate.
        self.assertLess(
            workflow.index("id: ver"),
            workflow.index("ref: v${{ steps.ver.outputs.version }}"),
            "version is resolved after the checkout that depends on it",
        )

    def test_release_audits_dependencies(self):
        """CI does not trigger on tags, so the release build must audit itself.

        Without this, a tag cut from a commit that never went through a branch
        push would publish with no advisory gate at all.
        """
        workflow = read(".github/workflows/release.yml")
        self.assertIn("npm audit --audit-level=high", workflow,
                      "release workflow publishes without an audit gate")
        self.assertLess(
            workflow.index("npm ci"),
            workflow.index("npm audit --audit-level=high"),
            "audit runs before dependencies are installed",
        )

    def test_release_does_not_cancel_a_publish_in_progress(self):
        """Two tags pushed together must not race, and a publish must not be cut.

        A cancelled run leaves uploaded assets on a release that was never
        finalized, which is exactly the orphan state that blocks re-publishing.
        """
        workflow = read(".github/workflows/release.yml")
        self.assertIn("concurrency:", workflow, "release workflow has no concurrency group")
        self.assertIn("cancel-in-progress: false", workflow,
                      "release must never cancel a publish in progress")

    def test_every_bundled_dependency_has_a_permissive_licence(self):
        """Every package the release tarball contains must be redistributable."""
        nm = os.path.join(ROOT, "lsp", "node_modules")
        if not os.path.isdir(nm):
            self.skipTest("lsp/node_modules not installed")

        seen = {}
        for entry in sorted(os.listdir(nm)):
            candidates = []
            if entry.startswith("@"):
                for inner in os.listdir(os.path.join(nm, entry)):
                    candidates.append(os.path.join(entry, inner))
            else:
                candidates.append(entry)

            for rel in candidates:
                pkg_json = os.path.join(nm, rel, "package.json")
                if not os.path.isfile(pkg_json):
                    continue
                with open(pkg_json, encoding="utf-8") as fh:
                    meta = json.load(fh)
                seen[rel] = meta.get("license") or meta.get("licenses") or "UNKNOWN"

        self.assertTrue(seen, "no packages found to audit")
        bad = {}
        for name, lic in seen.items():
            if isinstance(lic, list):
                lic = " OR ".join(str(x) for x in lic)
            normalised = str(lic).replace("(", "").replace(")", "").strip()
            if normalised in COPYLEFT:
                bad[name] = normalised
            elif normalised not in PERMISSIVE:
                bad[name] = f"unrecognised: {normalised}"
        self.assertEqual(bad, {}, f"non-redistributable or unknown licences: {bad}")

    def test_bundled_dependencies_ship_their_licence_text(self):
        """MIT/ISC require the notice to travel with the code."""
        nm = os.path.join(ROOT, "lsp", "node_modules")
        if not os.path.isdir(nm):
            self.skipTest("lsp/node_modules not installed")

        missing = []
        for entry in sorted(os.listdir(nm)):
            rels = (
                [os.path.join(entry, i) for i in os.listdir(os.path.join(nm, entry))]
                if entry.startswith("@")
                else [entry]
            )
            for rel in rels:
                base = os.path.join(nm, rel)
                if not os.path.isfile(os.path.join(base, "package.json")):
                    continue
                names = {f.lower() for f in os.listdir(base)}
                if not any(n.startswith(("license", "licence", "copying")) for n in names):
                    missing.append(rel)
        self.assertEqual(missing, [], f"these ship no licence file: {missing}")

    def test_root_licence_enumerates_bundled_third_party_code(self):
        text = read("LICENSE")
        for needle in ("psl-parser", "psl-linter", "graceful-fs", "minimatch"):
            self.assertIn(
                needle, text, f"root LICENSE must name {needle}, which ships in the tarball"
            )

    def test_no_employer_name_in_readme_prose(self):
        """Organisation names may appear in licence files, not in the README."""
        readme = read("README.md")
        for table in re.finditer(r"ing-bank", readme, re.IGNORECASE):
            start = readme.rfind("\n", 0, table.start()) + 1
            line = readme[start : readme.find("\n", table.start())]
            # A licence/attribution URL is acceptable; prose is not.
            self.assertIn(
                "github.com",
                line,
                f"employer named in README prose: {line.strip()}",
            )

    def test_workflows_are_valid_yaml(self):
        yq = shutil_which("yq")
        if not yq:
            self.skipTest("yq not installed")
        wf_dir = os.path.join(ROOT, ".github", "workflows")
        for name in sorted(os.listdir(wf_dir)):
            if not name.endswith((".yml", ".yaml")):
                continue
            proc = subprocess.run(
                [yq, "e", ".", os.path.join(wf_dir, name)], capture_output=True, text=True
            )
            self.assertEqual(proc.returncode, 0, f"{name}: {proc.stderr}")

    def test_readme_documents_every_env_override(self):
        readme = read("README.md")
        installer = read("install.sh")
        declared = set(re.findall(r"PSL_FRESH_[A-Z_]+", installer))
        for var in sorted(declared):
            self.assertIn(var, readme, f"{var} is supported but undocumented in README")

    def test_capture_script_is_posix_sh(self):
        """The capture tool is run as `sh scripts/capture-lsp.sh`, not bash.

        It sits between an editor and a language server on someone else's
        machine, so a bashism here fails at the least useful moment — mid
        capture — and silently produces an empty log.
        """
        path = os.path.join(ROOT, "scripts", "capture-lsp.sh")
        self.assertTrue(os.path.isfile(path), "scripts/capture-lsp.sh is missing")
        self.assertTrue(os.access(path, os.X_OK), "scripts/capture-lsp.sh is not executable")
        text = read("scripts/capture-lsp.sh")
        self.assertTrue(text.startswith("#!/bin/sh\n"), "capture-lsp.sh must be a sh script")
        for bad in ("[[", "function ", "pipefail"):
            self.assertNotIn(bad, text, "bashism in capture-lsp.sh: %r" % bad)
        self.assertIn("PSL_LSP_LOG", read("README.md"), "README does not document PSL_LSP_LOG")

    def test_ci_workflow_exists_and_runs_the_shared_suite(self):
        """CI must call the same runner a human does, not a parallel copy."""
        ci = read(".github/workflows/ci.yml")
        self.assertIn("scripts/run-tests.sh", ci, "CI should invoke the shared test runner")
        self.assertIn("pull_request", ci, "CI must run on pull requests")

    def test_release_workflow_uses_the_shared_assembler(self):
        """Inline assembly is how a release ships something untested."""
        release = read(".github/workflows/release.yml")
        self.assertIn("scripts/assemble-release.sh", release)
        self.assertIn("scripts/run-tests.sh", release, "releases must be gated on the suite")

    def test_ci_runs_a_dependency_audit(self):
        """The audit rule is only enforced by a machine, not by good intentions."""
        ci = read(".github/workflows/ci.yml")
        self.assertIn("npm audit", ci, "CI should run npm audit")
        self.assertIn("--audit-level=high", ci)

    def test_known_moderate_advisory_is_documented(self):
        """An unfixable advisory must be recorded, not silently tolerated."""
        readme = read("README.md")
        self.assertIn("Dependency audit", readme)
        self.assertIn("minimatch", readme)
        self.assertIn("makeRe", readme, "document why the fix is unavailable")
        # The exception must point at the upstream tracker, or it is just a
        # comment nobody will find again.
        self.assertIn(
            "ing-bank/psl-linter/issues",
            readme,
            "link the upstream issue that tracks the exception",
        )

    def test_ci_has_a_single_stable_required_check(self):
        """Branch protection names one context; the matrix must not leak into it."""
        ci = read(".github/workflows/ci.yml")
        self.assertIn("ci-required", ci)
        # The required context must be a job with no matrix of its own.
        block = ci.split("ci-required:", 1)[1]
        self.assertNotIn("matrix:", block.split("runs-on", 1)[1])

    def test_dependabot_config_exists_and_parses(self):
        """A malformed dependabot.yml fails silently: no updates, no error."""
        text = read(".github/dependabot.yml")
        self.assertIn("version: 2", text)
        entries = dependabot_entries(text)
        self.assertTrue(entries, "dependabot.yml declares no updates")
        for entry in entries:
            self.assertTrue(entry["ecosystem"], "entry has no package-ecosystem")
            self.assertTrue(entry["directory"], "entry has no directory")
            self.assertTrue(entry["has_schedule"], "entry has no schedule block")
            self.assertIn(
                entry["interval"],
                ALLOWED_INTERVALS,
                "invalid schedule interval: %r" % (entry["interval"],),
            )

    def test_dependabot_scans_the_directories_that_have_manifests(self):
        """Point Dependabot at real manifests, or it reports nothing forever."""
        text = read(".github/dependabot.yml")
        npm_dirs = [
            e["directory"] for e in dependabot_entries(text) if e["ecosystem"] == "npm"
        ]
        self.assertTrue(npm_dirs, "no npm ecosystem configured")
        for directory in npm_dirs:
            manifest = os.path.join(ROOT, directory.lstrip("/"), "package.json")
            self.assertTrue(
                os.path.isfile(manifest),
                f"dependabot watches {directory} but it has no package.json",
            )
        # The lockfile must exist in the same directory, not just the manifest,
        # or Dependabot edits package.json and breaks `npm ci`.
        for directory in npm_dirs:
            lock = os.path.join(ROOT, directory.lstrip("/"), "package-lock.json")
            self.assertTrue(
                os.path.isfile(lock), f"{directory} has no lockfile to keep in sync"
            )

    def test_dependabot_ignores_and_readme_agree(self):
        """An ignore without its documentation is a silently suppressed alert."""
        ignored = set()
        for entry in dependabot_entries(read(".github/dependabot.yml")):
            ignored.update(entry["ignores"])
        ignored.discard("*")
        if not ignored:
            return
        readme = read("README.md")
        for name in ignored:
            # Each suppression must be justified somewhere a user can find,
            # including the reason a normal fix is unavailable.
            self.assertIn(
                name,
                readme,
                f"{name} is ignored in dependabot.yml but not explained in the README",
            )
            self.assertIn(
                "Dependency audit",
                readme,
                f"{name} needs the README's audit section to justify the ignore",
            )

    def test_dependabot_does_not_automatically_merge(self):
        """Updates must pass the same review gate as hand-written changes."""
        # Strip comments first: prose *describing* the rule must not fail it.
        # Matching raw text made this test fail on its own explanatory comment.
        code = _strip_yaml_comments(read(".github/dependabot.yml"))
        self.assertNotIn(
            "auto-merge",
            code,
            "auto-merge would bypass review and CI gating",
        )
        # No workflow may merge pull requests without a human in the loop.
        wf_dir = os.path.join(ROOT, ".github", "workflows")
        for name in sorted(os.listdir(wf_dir)):
            if not name.endswith((".yml", ".yaml")):
                continue
            body = _strip_yaml_comments(read(os.path.join(".github", "workflows", name)))
            self.assertNotIn(
                "gh pr merge",
                body,
                f"{name} merges pull requests without review",
            )
            # `pull_request_target` plus a checkout of the PR head is the
            # classic way to hand a fork write access; neither is needed here.
            self.assertNotIn(
                "pull_request_target",
                body,
                f"{name} uses pull_request_target, which runs with write access",
            )


def _strip_yaml_comments(text):
    """Drop YAML comments so prose about a rule cannot trip a test for it."""
    out = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        out.append(line)
    return "\n".join(out)


ALLOWED_INTERVALS = {
    "daily",
    "weekly",
    "monthly",
    "quarterly",
    "semiannually",
    "yearly",
}


def _scalar(line):
    """Return the value after the first ':' on a YAML line, unquoted."""
    if ":" not in line:
        return ""
    return line.split(":", 1)[1].strip().strip("'\"")


def dependabot_entries(text):
    """Parse the `updates:` list of a dependabot.yml, without PyYAML.

    A test that skips when PyYAML is absent proves nothing on the machine that
    lacks it, and CI's own YAML step tolerates the import failing too -- so the
    dependency would make these checks decorative. The subset of YAML used by a
    dependabot file is small, so it is scanned directly instead.
    """
    entries = []
    current = None
    for raw in _strip_yaml_comments(text).splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("- package-ecosystem:"):
            if current is not None:
                entries.append(current)
            current = {
                "ecosystem": _scalar(line),
                "directory": "",
                "interval": "",
                "has_schedule": False,
                "ignores": [],
            }
            continue
        if current is None:
            continue
        body = line[2:].strip() if line.startswith("- ") else line
        if body.startswith("directory:"):
            current["directory"] = _scalar(body)
        elif body.startswith("schedule:"):
            current["has_schedule"] = True
        elif body.startswith("interval:"):
            current["interval"] = _scalar(body)
        elif body.startswith("dependency-name:"):
            current["ignores"].append(_scalar(body))
    if current is not None:
        entries.append(current)
    return entries


def shutil_which(name):
    for d in os.environ.get("PATH", "").split(os.pathsep):
        cand = os.path.join(d, name)
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


if __name__ == "__main__":
    unittest.main(verbosity=2)
