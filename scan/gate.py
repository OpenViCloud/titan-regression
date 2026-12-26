#!/usr/bin/env python3
"""Decides whether a scanner's report fails the CI of an OpenViCloud repository.

    python3 gate.py <go|npm|nuget|code> <report.json> [--exceptions <file>]

What fails, per report (titan-ops architecture/dependency-scan.md#scan-gate):
    go     `govulncheck -format json`: a vulnerable function this code calls (Go advisories carry no severity)
    npm    `npm audit --json`: an advisory of severity high or critical
    nuget  `dotnet list package --vulnerable --include-transitive --format json`: severity High or Critical
    code   CodeQL SARIF: a security rule whose score is 7.0 or more

The exceptions file has one exception a line, `<report> <id> <last day, YYYY-MM-DD> <reason>`; `#` starts a comment.
The id is the one this script prints. An exception whose day has passed, or lies more than 90 days ahead, fails too.
A report that is empty or that says the scan went wrong fails: nothing was measured.
"""
import argparse
import datetime
import json
import sys

LONGEST_EXCEPTION = datetime.timedelta(days=90)
FAILING_SCORE = 7.0


class NotMeasured(Exception):
    pass


def go_findings(text):
    decoder = json.JSONDecoder()
    position = 0
    reached_the_code = False
    findings = {}
    while text[position:].strip():
        position += len(text[position:]) - len(text[position:].lstrip())
        message, position = decoder.raw_decode(text, position)
        # Printed once the code is loaded and the advisories are fetched.
        if message.get("progress", {}).get("message", "").startswith("Checking the code"):
            reached_the_code = True
        finding = message.get("finding")
        if finding and finding["trace"][0].get("function"):
            called = finding["trace"][0]
            findings[finding["osv"]] = (f"{called['module']} {called.get('version', '')}, "
                                        f"fixed in {finding.get('fixed_version', 'no version')}")
    if not reached_the_code:
        raise NotMeasured("govulncheck never reached the code")
    return findings


def npm_findings(text):
    report = json.loads(text)
    if "vulnerabilities" not in report:
        raise NotMeasured(f"npm audit: {report.get('message') or report.get('error')}")
    findings = {}
    for package, entry in report["vulnerabilities"].items():
        for advisory in entry["via"]:
            # A string names another package of this report, which carries the advisory itself.
            if isinstance(advisory, dict) and advisory["severity"] in ("high", "critical"):
                advisory_id = advisory["url"].rsplit("/", 1)[-1]
                findings[advisory_id] = f"{package} {advisory['range']}, {advisory['severity']}: {advisory['title']}"
    return findings


def nuget_findings(text):
    report = json.loads(text)
    errors = [problem["text"] for problem in report.get("problems", []) if problem.get("level") == "error"]
    if errors or not report.get("projects"):
        raise NotMeasured(f"dotnet list package: {errors or 'no project'}")
    findings = {}
    for project in report["projects"]:
        for framework in project.get("frameworks", []):
            for package in framework.get("topLevelPackages", []) + framework.get("transitivePackages", []):
                for advisory in package.get("vulnerabilities", []):
                    if advisory["severity"].lower() in ("high", "critical"):
                        advisory_id = advisory["advisoryurl"].rsplit("/", 1)[-1]
                        findings[advisory_id] = f"{package['id']} {package['resolvedVersion']}, {advisory['severity']}"
    return findings


def code_findings(text):
    report = json.loads(text)
    findings = {}
    rules_read = 0
    for run in report.get("runs", []):
        if any(not invocation.get("executionSuccessful", True) for invocation in run.get("invocations", [])):
            raise NotMeasured("CodeQL says its run did not succeed")
        rules = {}
        for component in [run["tool"]["driver"]] + run["tool"].get("extensions", []):
            for rule in component.get("rules", []):
                rules[rule["id"]] = rule
        rules_read += len(rules)
        for result in run.get("results", []):
            properties = rules[result["ruleId"]].get("properties", {})
            if float(properties.get("security-severity", 0)) < FAILING_SCORE:
                continue
            place = result["locations"][0]["physicalLocation"]
            path = place["artifactLocation"]["uri"]
            line = place.get("region", {}).get("startLine", 0)
            findings[f"{result['ruleId']}:{path}:{line}"] = result["message"]["text"].splitlines()[0]
    if rules_read == 0:
        raise NotMeasured("the SARIF file names no rule")
    return findings


READERS = {"go": go_findings, "npm": npm_findings, "nuget": nuget_findings, "code": code_findings}


def read_exceptions(text, today):
    """The exceptions in force as {(report, id): reason}, and one line for each that is not written as it must be."""
    in_force = {}
    refused = []
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        fields = line.split(maxsplit=3)
        if len(fields) < 4 or fields[0] not in READERS:
            refused.append(f"not `<report> <id> <last day> <reason>`: {line}")
            continue
        report, finding_id, last_day_text, reason = fields
        try:
            last_day = datetime.date.fromisoformat(last_day_text)
        except ValueError:
            refused.append(f"not a day: {line}")
            continue
        if last_day < today:
            refused.append(f"expired: {line}")
        elif last_day > today + LONGEST_EXCEPTION:
            refused.append(f"more than {LONGEST_EXCEPTION.days} days ahead: {line}")
        else:
            in_force[(report, finding_id)] = f"until {last_day}: {reason}"
    return in_force, refused


def gate(kind, report_text, exceptions_text, today):
    """The lines to print and whether the scan passes."""
    try:
        findings = READERS[kind](report_text)
    except (NotMeasured, json.JSONDecodeError) as error:
        return [f"NOT MEASURED {error}", f"SCAN_RESULT={kind} NOT_MEASURED"], False
    in_force, refused = read_exceptions(exceptions_text, today)
    lines = [f"EXCEPTION REFUSED {line}" for line in refused]
    failing = 0
    for finding_id, what in sorted(findings.items()):
        if (kind, finding_id) in in_force:
            lines.append(f"EXCEPTED {finding_id} {what} ({in_force[(kind, finding_id)]})")
        else:
            failing += 1
            lines.append(f"FOUND {finding_id} {what}")
    passed = failing == 0 and not refused
    lines.append(f"SCAN_RESULT={kind} {'OK' if passed else 'FAILED'} found={failing} "
                 f"excepted={len(findings) - failing} exceptions_refused={len(refused)}")
    return lines, passed


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("kind", choices=sorted(READERS))
    parser.add_argument("report")
    parser.add_argument("--exceptions", help="a missing file is a repository without exceptions")
    arguments = parser.parse_args()
    with open(arguments.report, encoding="utf-8") as report:
        report_text = report.read()
    exceptions_text = ""
    if arguments.exceptions:
        try:
            with open(arguments.exceptions, encoding="utf-8") as exceptions:
                exceptions_text = exceptions.read()
        except FileNotFoundError:
            pass
    lines, passed = gate(arguments.kind, report_text, exceptions_text, datetime.date.today())
    print("\n".join(lines))
    sys.exit(0 if passed else 1)


if __name__ == "__main__":
    main()
