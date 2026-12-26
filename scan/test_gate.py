#!/usr/bin/env python3
"""Tests of gate.py: python3 scan/test_gate.py"""
import datetime
import json
import unittest

import gate

TODAY = datetime.date(2026, 12, 25)
CHECKING = {"progress": {"message": "Checking the code against the vulnerabilities..."}}


def go_report(*findings):
    return "\n".join(json.dumps(message, indent=2) for message in [CHECKING, *findings])


def go_finding(advisory, called):
    frame = {"module": "example.com/lib", "version": "v1.0.0", "package": "example.com/lib/x"}
    if called:
        frame["function"] = "Parse"
    return {"finding": {"osv": advisory, "fixed_version": "v1.0.1", "trace": [frame]}}


def npm_report(severity):
    advisory = {"url": "https://github.com/advisories/GHSA-aaaa", "severity": severity, "range": "<2", "title": "T"}
    return json.dumps({"vulnerabilities": {"lib": {"via": [advisory]}, "parent": {"via": ["lib"]}}})


def nuget_report(severity):
    package = {"id": "Lib", "resolvedVersion": "1.0.0", "vulnerabilities": [
        {"severity": severity, "advisoryurl": "https://github.com/advisories/GHSA-bbbb"}]}
    return json.dumps({"projects": [{"path": "a"}, {"path": "b", "frameworks": [{"transitivePackages": [package]}]}]})


def code_report(score, in_extension=False, succeeded=True):
    rules = [{"id": "cs/sql-injection", "properties": {"security-severity": score}}]
    tool = {"driver": {"name": "CodeQL"}, "extensions": [{"rules": rules}]} if in_extension \
        else {"driver": {"name": "CodeQL", "rules": rules}}
    results = [{"ruleId": "cs/sql-injection", "message": {"text": "Query built from input."}, "locations": [
        {"physicalLocation": {"artifactLocation": {"uri": "a/B.cs"}, "region": {"startLine": line}}}]}
        for line in (7, 30)]
    return json.dumps({"runs": [{"tool": tool, "results": results, "invocations": [{"executionSuccessful": succeeded}]}]})


class Gate(unittest.TestCase):
    def check(self, kind, report, passes, exceptions=""):
        lines, passed = gate.gate(kind, report, exceptions, TODAY)
        self.assertEqual(passes, passed, lines)
        return "\n".join(lines)

    def test_go_fails_on_a_called_function_only(self):
        self.assertIn("FOUND GO-1", self.check("go", go_report(go_finding("GO-1", True)), False))
        self.check("go", go_report(go_finding("GO-1", False)), True)

    def test_npm_and_nuget_fail_from_high_up(self):
        for severity, passes in [("moderate", True), ("high", False), ("critical", False)]:
            self.check("npm", npm_report(severity), passes)
            self.check("nuget", nuget_report(severity.capitalize()), passes)

    def test_code_fails_from_seven_up(self):
        for in_extension in (False, True):
            self.check("code", code_report("6.9", in_extension), True)
            self.assertIn("FOUND cs/sql-injection:a/B.cs:7 ", self.check("code", code_report("7.0", in_extension), False))

    def test_a_scan_that_did_not_run_fails(self):
        self.check("go", "", False)
        self.check("go", json.dumps({"config": {}}), False)
        self.check("npm", json.dumps({"message": "503 from the registry"}), False)
        self.check("nuget", json.dumps({"projects": []}), False)
        self.check("nuget", json.dumps({"projects": [{}], "problems": [{"level": "error", "text": "no source"}]}), False)
        self.check("code", json.dumps({"runs": []}), False)
        self.check("code", code_report("6.9", succeeded=False), False)
        self.check("code", "not json", False)

    def test_an_exception_covers_its_own_report_and_id(self):
        report = npm_report("high")
        self.assertIn("EXCEPTED GHSA-aaaa", self.check("npm", report, True, "# why\nnpm GHSA-aaaa 2027-01-31 no fix yet"))
        self.check("npm", report, False, "npm GHSA-other 2027-01-31 no fix yet")
        self.check("npm", report, False, "nuget GHSA-aaaa 2027-01-31 no fix yet")

    def test_an_exception_for_one_line_leaves_the_rule_on_for_the_rest_of_the_file(self):
        lines = self.check("code", code_report("9.8"), False, "code cs/sql-injection:a/B.cs:7 2027-01-31 constant text")
        self.assertIn("EXCEPTED cs/sql-injection:a/B.cs:7 ", lines)
        self.assertIn("FOUND cs/sql-injection:a/B.cs:30 ", lines)

    def test_an_exception_holds_through_its_last_day(self):
        self.check("npm", npm_report("high"), True, "npm GHSA-aaaa 2026-12-25 last day is today")
        self.check("npm", npm_report("high"), False, "npm GHSA-aaaa 2026-12-24 was yesterday")

    def test_a_badly_written_exception_fails_even_a_clean_scan(self):
        for line in ["npm GHSA-aaaa 2027-01-31", "npm GHSA-aaaa soon no fix", "yarn GHSA-aaaa 2027-01-31 no fix",
                     "npm GHSA-aaaa 2027-03-26 91 days ahead", "npm GHSA-aaaa 2026-12-24 expired"]:
            self.check("npm", npm_report("low"), False, line)
        self.check("npm", npm_report("low"), True, "npm GHSA-aaaa 2027-03-25 90 days ahead")


if __name__ == "__main__":
    unittest.main()
