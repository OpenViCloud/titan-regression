#!/usr/bin/env python3
"""Tests of count-cases.py. Run: python3 test_count_cases.py"""
import contextlib
import importlib.util
import io
import pathlib
import tempfile
import unittest

_spec = importlib.util.spec_from_file_location(
    "count_cases", pathlib.Path(__file__).resolve().parent / "count-cases.py")
count_cases = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(count_cases)

PLAN = """# Regression plan

## smoke

| ID | Bước | Kỳ vọng | Nguồn |
|---|---|---|---|
| SMOKE-01 | a | b | c |
| SMOKE-02 | a | b | c |

## firewall

| FW-01 | a | b | c |
| FW-02 | a | b | c |
| FW-03 | a | b | c |
| FW-04 (host) | a | b | c |

## site — trang không đăng nhập

| SITE-01 | a | b | c |
"""

LOG = """
  ✓  1 [chromium] › e2e/smoke.spec.ts:10:7 › smoke › SMOKE-01..02 health and clusters (1.0s)
  ✓  2 [chromium] › e2e/firewall.spec.ts:84:7 › firewall › FW-01 a rule is 201 (1.5m)
  ✘  3 [chromium] › e2e/firewall.spec.ts:124:7 › firewall › FW-02 quota (2.2m)
  -  4 [chromium] › e2e/firewall.spec.ts:142:7 › firewall › FW-03 an unknown ruleId is 404
  ✓  5 [chromium] › e2e/firewall.spec.ts:150:7 › firewall › FW-03 again (1s)
  1) [chromium] › e2e/firewall.spec.ts:124:7 › firewall › FW-02 quota
"""


class PlanIds(unittest.TestCase):
    def test_ids_are_grouped_by_the_first_word_of_the_heading(self):
        self.assertEqual(count_cases.plan_ids(PLAN), {
            "smoke": ["SMOKE-01", "SMOKE-02"],
            "firewall": ["FW-01", "FW-02", "FW-03", "FW-04"],
            "site": ["SITE-01"],
        })


class LogMarks(unittest.TestCase):
    def test_a_range_in_a_title_marks_every_id_in_it(self):
        marks = count_cases.log_marks(LOG)
        self.assertEqual(marks["SMOKE-01"], "pass")
        self.assertEqual(marks["SMOKE-02"], "pass")

    def test_the_failure_summary_line_is_not_a_result(self):
        # "  1) [chromium] › … FW-02" repeats a failure; only the ✘ line counts.
        self.assertEqual(count_cases.log_marks(LOG)["FW-02"], "fail")

    def test_the_worst_mark_wins_when_an_id_has_several_tests(self):
        self.assertEqual(count_cases.log_marks(LOG)["FW-03"], "skip")

    def test_an_ellipsis_range_is_expanded_too(self):
        marks = count_cases.log_marks("  ✓  1 [chromium] › a.spec.ts:1:1 › vm › SSH-01…03 keys (1s)\n")
        self.assertEqual(sorted(marks), ["SSH-01", "SSH-02", "SSH-03"])


class Tally(unittest.TestCase):
    def test_ids_without_a_line_are_listed_per_module(self):
        rows, unseen, extra = count_cases.tally(count_cases.plan_ids(PLAN), count_cases.log_marks(LOG))
        self.assertEqual(rows["firewall"], {"plan": 4, "pass": 1, "fail": 1, "skip": 1, "unseen": 1})
        self.assertEqual(rows["smoke"], {"plan": 2, "pass": 2, "fail": 0, "skip": 0, "unseen": 0})
        self.assertEqual(unseen, {"firewall": ["FW-04"], "site": ["SITE-01"]})
        self.assertEqual(extra, [])

    def test_an_id_in_a_log_but_not_in_the_plan_is_reported(self):
        marks = count_cases.log_marks("  ✓  1 [chromium] › a.spec.ts:1:1 › x › ZZ-09 stray (1s)\n")
        _, _, extra = count_cases.tally(count_cases.plan_ids(PLAN), marks)
        self.assertEqual(extra, ["ZZ-09"])


    def test_a_word_shaped_like_an_id_whose_prefix_the_plan_lacks_is_not_an_id(self):
        log = "  ✓  1 [chromium] › a.spec.ts:1:1 › x › FW-01 user data over 32768 bytes of UTF-8 is 400 (1s)\n"
        prefixes = count_cases.plan_prefixes(count_cases.plan_ids(PLAN))
        marks = count_cases.log_marks(log, prefixes)
        self.assertEqual(marks, {"FW-01": "pass"})
        _, _, extra = count_cases.tally(count_cases.plan_ids(PLAN), marks)
        self.assertEqual(extra, [])

    def test_an_unplanned_number_of_a_planned_prefix_is_still_reported(self):
        prefixes = count_cases.plan_prefixes(count_cases.plan_ids(PLAN))
        marks = count_cases.log_marks("  ✓  1 [chromium] › a.spec.ts:1:1 › x › FW-09 stray (1s)\n", prefixes)
        _, _, extra = count_cases.tally(count_cases.plan_ids(PLAN), marks)
        self.assertEqual(extra, ["FW-09"])

class TwoLanes(unittest.TestCase):
    """Both lanes' runner.log go into one count: an ID is counted once, with its worst mark."""

    LANE_A = "  ✓  1 [chromium] › e2e/smoke.spec.ts:10:7 › smoke › SMOKE-01..02 health (1s)\n" + \
             "  ✓  2 [chromium] › e2e/firewall.spec.ts:84:7 › firewall › FW-01 rule (1s)\n"
    LANE_B = "  ✓  1 [chromium] › e2e/smoke.spec.ts:10:7 › smoke › SMOKE-01 health (1s)\n" + \
             "  ✘  2 [chromium] › e2e/smoke.spec.ts:20:7 › smoke › SMOKE-02 clusters (1s)\n"

    def test_an_id_both_lanes_ran_is_counted_once_with_the_worst_mark(self):
        merged = count_cases.merge_marks([count_cases.log_marks(self.LANE_A), count_cases.log_marks(self.LANE_B)])
        self.assertEqual(merged["SMOKE-01"], "pass")
        self.assertEqual(merged["SMOKE-02"], "fail")
        rows, _, _ = count_cases.tally(count_cases.plan_ids(PLAN), merged)
        self.assertEqual((rows["smoke"]["pass"], rows["smoke"]["fail"]), (1, 1))

    def test_the_order_of_the_logs_does_not_matter(self):
        a, b = count_cases.log_marks(self.LANE_A), count_cases.log_marks(self.LANE_B)
        self.assertEqual(count_cases.merge_marks([a, b]), count_cases.merge_marks([b, a]))


class RerunTest(unittest.TestCase):
    """A re-run's log beside the main job's."""

    def line(self, mark, title):
        return "  %s  1 [chromium] › e2e/firewall.spec.ts:84:7 › firewall › %s (1s)\n" % (mark, title)

    def merged(self, *logs):
        return count_cases.merge_marks([count_cases.log_marks(log) for log in logs])

    def test_a_pass_of_a_rerun_beats_the_skip_of_the_main_job_in_either_order(self):
        skipped, passed = self.line("-", "FW-01 rule"), self.line("✓", "FW-01 rule")
        self.assertEqual(self.merged(skipped, passed), {"FW-01": "pass"})
        self.assertEqual(self.merged(passed, skipped), {"FW-01": "pass"})

    def test_a_fail_of_any_log_stays_the_worst(self):
        failed, passed, skipped = self.line("✘", "FW-01 rule"), self.line("✓", "FW-01 rule"), self.line("-", "FW-01 rule")
        self.assertEqual(self.merged(failed, passed), {"FW-01": "fail"})
        self.assertEqual(self.merged(skipped, passed, failed), {"FW-01": "fail"})

    def test_within_one_log_a_skipped_part_still_makes_the_case_a_skip(self):
        self.assertEqual(self.merged(self.line("✓", "FW-01 one half") + self.line("-", "FW-01 the other half")), {"FW-01": "skip"})


class HoldTest(unittest.TestCase):
    """Cases that wait on a HOLD the agent answers, read from the specs."""

    SPECS = {
        "phase4/host.spec.ts": """
async function hold(step: string): Promise<boolean> {
  return true
}
test('FW-01 the agent\\'s step', async () => {
  if (!await hold('fw01-before', { a: 1 })) {
  }
})
test('FW-02 no agent here', async () => {
  const threshold = limit(3) // no hold in it
})
""",
        "backup/restore/restore.spec.ts": """
async function askUrl(step: string): Promise<void> {
  await hold(step, {})
}
test('SMOKE-01 through a helper', async () => {
  await askUrl('smoke01')
})
test('SMOKE-02 nothing', async () => {})
test('a set-up with no ID', async () => {
  await hold('fw03-before', {})
})
""",
    }

    def write(self, tmp):
        root = pathlib.Path(tmp)
        for name, text in self.SPECS.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(text, encoding="utf-8")
        (root / "plan.md").write_text(PLAN, encoding="utf-8")
        return root

    def test_a_case_waits_on_a_hold_by_its_test_by_a_helper_or_by_the_name_of_the_step(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(count_cases.hold_ids(self.write(tmp), {"FW", "SMOKE"}), {"FW-01", "SMOKE-01", "FW-03"})

    def test_the_unseen_and_the_skipped_lists_mark_them(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self.write(tmp)
            log = root / "runner.log"
            log.write_text("  -  1 [chromium] › a.spec.ts:1:1 › x › FW-01 step\n  -  2 [chromium] › a.spec.ts:1:1 › x › FW-02 other\n",
                           encoding="utf-8")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                count_cases.main(["--plan", str(root / "plan.md"), str(log)])
            self.assertIn("skip firewall: FW-01(hold) FW-02\n", out.getvalue())
            self.assertIn("unseen firewall: FW-03(hold) FW-04\n", out.getvalue())
            self.assertIn("unseen smoke: SMOKE-01(hold) SMOKE-02\n", out.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
