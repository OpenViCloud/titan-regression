#!/usr/bin/env python3
"""Tests of run-site.sh against a fake npm and npx. Run: python3 test_run_site.py"""
import json
import os
import pathlib
import subprocess
import tempfile
import textwrap
import unittest

HERE = pathlib.Path(__file__).resolve().parent

# Each fake writes its argument list as one JSON line into $FAKE_STATE/calls (with its name and cwd).
# npm: `init -y` writes package.json; `install` exits FAKE_NPM_RC (default 0).
# npx: `playwright install --dry-run chromium` names FAKE_BROWSER_DIR as the install location; `playwright test`
# prints a list-reporter line, writes SITE-07-x.png into $RESULTS_DIR and exits FAKE_RC (default 0).
FAKE = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, pathlib, sys
    name = pathlib.Path(sys.argv[0]).name
    args = sys.argv[1:]
    with open(pathlib.Path(os.environ["FAKE_STATE"]) / "calls", "a") as calls:
        calls.write(json.dumps({"tool": name, "args": args, "cwd": os.getcwd()}) + "\\n")
    if name == "npm":
        if args[:1] == ["init"]:
            pathlib.Path("package.json").write_text("{}")
        elif args[:1] == ["install"]:
            sys.exit(int(os.environ.get("FAKE_NPM_RC", "0")))
    elif args[:3] == ["playwright", "install", "--dry-run"]:
        print("Chrome for Testing 151.0.7922.34 (playwright chromium v1234)")
        print("  Install location:    " + os.environ["FAKE_BROWSER_DIR"])
        print("  Download url:        https://cdn.playwright.dev/builds/cft/chrome-linux64.zip")
        print("")
    elif args[:2] == ["playwright", "test"]:
        print("Running 1 test using 1 worker")
        print("  \\u2713  1 [chromium] \\u203a site-landing.spec.ts:1:5 \\u203a SITE-07 the CLI block (1.0s)")
        results = pathlib.Path(os.environ["RESULTS_DIR"])
        results.mkdir(parents=True, exist_ok=True)
        (results / "SITE-07-en-375.png").write_bytes(b"png")
        print("  1 passed (1.0s)")
        sys.exit(int(os.environ.get("FAKE_RC", "0")))
''')


def run(browser_installed=True, earlier_png=False, **extra_env):
    """(exit code, output, calls, runner.log text or None, files in out, files in out/work/e2e) of one run."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp = pathlib.Path(tmp)
        bin_dir, state, out, browser = tmp / "bin", tmp / "state", tmp / "out", tmp / "ms-playwright" / "chromium-1234"
        for d in (bin_dir, state, out):
            d.mkdir(parents=True)
        if browser_installed:
            browser.mkdir(parents=True)
        if earlier_png:
            (out / "SITE-99-old.png").write_bytes(b"old")
        for tool in ("npm", "npx"):
            (bin_dir / tool).write_text(FAKE)
            (bin_dir / tool).chmod(0o755)
        env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", FAKE_STATE=str(state), FAKE_BROWSER_DIR=str(browser),
                   **extra_env)
        if "REGRESSION_GREP" not in extra_env:
            env.pop("REGRESSION_GREP", None)
        result = subprocess.run(["bash", str(HERE / "run-site.sh"), str(out)], env=env, capture_output=True, text=True,
                                timeout=60)
        calls = [json.loads(line) for line in (state / "calls").read_text().splitlines()] if (state / "calls").exists() else []
        log = (out / "runner.log").read_text() if (out / "runner.log").exists() else None
        files = sorted(p.name for p in out.iterdir() if p.is_file())
        e2e = sorted(p.name for p in (out / "work" / "e2e").iterdir()) if (out / "work" / "e2e").exists() else []
        return result.returncode, result.stdout + result.stderr, calls, log, files, e2e


def playwright_test_calls(calls):
    return [c["args"] for c in calls if c["tool"] == "npx" and c["args"][:2] == ["playwright", "test"]]


class RunSiteTest(unittest.TestCase):
    def test_every_test_runs_without_a_grep_and_the_log_is_written(self):
        code, out, calls, log, files, _ = run()
        self.assertEqual(playwright_test_calls(calls), [["playwright", "test"]], out)
        self.assertIsNotNone(log, out)
        self.assertIn("✓  1 [chromium] › site-landing.spec.ts:1:5 › SITE-07", log)
        self.assertIn("RUNNING ", log)
        self.assertTrue(log.rstrip().endswith("REGRESSION_EXIT=0"), log)
        self.assertNotIn("GREP ", log)
        self.assertIn("runner.log", files)
        self.assertEqual(code, 0, out)

    def test_a_grep_goes_to_playwright_as_one_argument(self):
        pattern = "SITE-0[12] from | SITE-27|x y"
        code, out, calls, log, _, _ = run(REGRESSION_GREP=pattern)
        self.assertEqual(playwright_test_calls(calls), [["playwright", "test", "--grep", pattern]], out)
        self.assertIn(f"GREP {pattern}", log)
        self.assertEqual(code, 0, out)

    def test_an_empty_grep_runs_every_test(self):
        code, out, calls, _, _, _ = run(REGRESSION_GREP="")
        self.assertEqual(playwright_test_calls(calls), [["playwright", "test"]], out)
        self.assertEqual(code, 0, out)

    def test_playwright_exit_code_passes_through(self):
        code, out, _, log, _, _ = run(FAKE_RC="1")
        self.assertIn("REGRESSION_EXIT=1", log)
        self.assertIn("REGRESSION_EXIT=1", out)
        self.assertEqual(code, 1, out)

    def test_playwright_is_installed_in_the_work_dir_at_the_runner_version(self):
        _, out, calls, _, _, _ = run()
        npm = [c for c in calls if c["tool"] == "npm"]
        self.assertEqual([c["args"] for c in npm],
                         [["init", "-y"], ["install", "--no-audit", "--no-fund", "--loglevel=error", "@playwright/test@1.62.1"]], out)
        self.assertTrue(all(c["cwd"].endswith("/out/work") for c in calls), calls)
        self.assertNotIn("-g", [a for c in npm for a in c["args"]])

    def test_npm_failing_stops_the_run(self):
        code, out, calls, log, _, _ = run(FAKE_NPM_RC="1")
        self.assertEqual(playwright_test_calls(calls), [])
        self.assertIn("NPM_INSTALL_FAILED", log)
        self.assertEqual(code, 3, out)

    def test_an_installed_chromium_is_used_as_it_is(self):
        _, out, calls, _, _, _ = run(browser_installed=True)
        installs = [c["args"] for c in calls if c["tool"] == "npx" and c["args"][:2] == ["playwright", "install"]]
        self.assertEqual(installs, [["playwright", "install", "--dry-run", "chromium"]], out)

    def test_a_missing_chromium_is_installed(self):
        code, out, calls, _, _, _ = run(browser_installed=False)
        installs = [c["args"] for c in calls if c["tool"] == "npx" and c["args"][:2] == ["playwright", "install"]]
        self.assertEqual(installs, [["playwright", "install", "--dry-run", "chromium"], ["playwright", "install", "chromium"]], out)
        self.assertEqual(code, 0, out)

    def test_specs_and_the_lib_files_they_import_are_copied_flat(self):
        _, out, _, _, _, e2e = run()
        site = sorted(p.name for p in (HERE / "site").glob("*.ts"))
        self.assertTrue(set(site) <= set(e2e), (site, e2e))
        self.assertIn("edge-retry.ts", e2e)
        self.assertNotIn("auth.ts", e2e)
        self.assertEqual(set(e2e) - set(site), {"edge-retry.ts"}, out)

    def test_screenshots_land_next_to_the_log_and_old_ones_go(self):
        _, out, _, _, files, _ = run(earlier_png=True)
        self.assertIn("SITE-07-en-375.png", files, out)
        self.assertNotIn("SITE-99-old.png", files)
        self.assertIn("screenshots: 1 file(s)", out)


if __name__ == "__main__":
    unittest.main()
