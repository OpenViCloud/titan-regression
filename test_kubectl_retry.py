#!/usr/bin/env python3
"""Tests of kubectl_retry.py: which error of which call is tried again, against a fake runner. Run: python3 test_kubectl_retry.py"""
import types
import unittest

import kubectl_retry

DIAL_TIMEOUT = "Unable to connect to the server: dial tcp 192.0.2.1:6443: i/o timeout\n"
REFUSED = "The connection to the server 192.0.2.1:6443 was refused - did you specify the right host or port?\n"
TLS = "Unable to connect to the server: net/http: TLS handshake timeout\n"
WAITING = ("Unable to connect to the server: net/http: request canceled while waiting for connection "
           "(Client.Timeout exceeded while awaiting headers)\n")
VALIDATING = ('error: error validating "STDIN": error validating data: failed to download openapi: '
              'Get "https://192.0.2.1:6443/openapi/v2?timeout=32s": dial tcp 192.0.2.1:6443: i/o timeout; if you choose to '
              "ignore these errors, turn validation off with --validate=false\n")
NEVER_SENT = (DIAL_TIMEOUT, REFUSED, TLS, WAITING, VALIDATING)

READ_TIMEOUT = "Unable to connect to the server: read tcp 192.0.2.2:5000->192.0.2.1:6443: read: i/o timeout\n"
HEADERS = "Unable to connect to the server: net/http: request canceled (Client.Timeout exceeded while awaiting headers)\n"
POST_CUT = 'error: error when creating "STDIN": Post "https://192.0.2.1:6443/apis/batch/v1/namespaces/r/jobs": EOF\n'
MAYBE_SENT = (READ_TIMEOUT, HEADERS, POST_CUT)

EXISTS = 'Error from server (AlreadyExists): error when creating "STDIN": jobs.batch "regression-vm-1" already exists\n'
NOT_CONNECTION = (
    'Error from server (NotFound): pods "x" not found\n',
    'Error from server (Forbidden): jobs.batch is forbidden: User "x" cannot create\n',
    EXISTS,
    "error: timed out waiting for the condition\n",
    "Unable to connect to the server: tls: failed to verify certificate: x509: certificate signed by unknown authority\n",
    # The API server answered: it is its own call to the node, or to a webhook, that failed.
    'Error from server: Get "https://192.0.2.9:10250/containerLogs/r/p/c": dial tcp 192.0.2.9:10250: i/o timeout\n',
    "Error from server: error dialing backend: dial tcp 192.0.2.9:10250: connect: connection refused\n",
    # A program in the pod, through exec.
    "curl: (7) Failed to connect to localhost port 80: Connection refused\ncommand terminated with exit code 7\n",
    "psql: error: connection to server at \"localhost\" failed: Connection refused\ncommand terminated with exit code 2\n",
    "error: dial tcp 192.0.2.5:5432: connect: connection refused\ncommand terminated with exit code 1\n",
    "",
)


class Calls:
    """Answers each call with the next (exit code, stderr), the last one repeating; `clock` moves by `takes` seconds a call."""

    def __init__(self, *answers, takes=0):
        self.answers, self.takes = answers, takes
        self.argv, self.inputs, self.waits, self.clock = [], [], [], 0

    def __call__(self, argv, **kwargs):
        code, stderr = self.answers[min(len(self.argv), len(self.answers) - 1)]
        self.argv.append(argv)
        self.inputs.append(kwargs.get("input"))
        self.clock += self.takes
        return types.SimpleNamespace(returncode=code, stdout="out" if code == 0 else "", stderr=stderr)

    def sleep(self, seconds):
        self.waits.append(seconds)
        self.clock += seconds

    def kubectl(self, *args, **kwargs):
        return kubectl_retry.run(["kubectl", "--kubeconfig", "kc", *args], call=self, sleep=self.sleep,
                                 clock=lambda: self.clock, say=lambda line: None, **kwargs)


READ = ("-n", "r", "get", "pods")
EXEC = ("exec", "-n", "r", "pod", "--", "touch", "/work/x")
CREATE = ("-n", "r", "create", "-f", "-")


class WhichErrorTest(unittest.TestCase):
    def test_a_request_that_never_left_is_sent_again_whatever_the_call(self):
        for args in (READ, EXEC, CREATE, ("rollout", "restart", "deployment/x")):
            for error in NEVER_SENT:
                with self.subTest(args=args, error=error):
                    calls = Calls((1, error), (1, error), (0, ""))
                    self.assertEqual(calls.kubectl(*args).returncode, 0)
                    self.assertEqual(len(calls.argv), 3)

    def test_a_request_that_may_have_arrived_is_sent_again_only_when_repeating_it_is_safe(self):
        for args, tries in ((READ, 2), (("cp", "a", "pod:/b"), 2), (("logs", "pod"), 2), (CREATE, 2),
                            (("wait", "--for=delete", "pod", "-l", "app=x", "--timeout=5m"), 2),
                            (("rollout", "status", "deployment/x", "--timeout=5m"), 2),
                            (("create", "job", "j", "--from=cronjob/c", "--dry-run=client"), 2),
                            (EXEC, 1), (("rollout", "restart", "deployment/x"), 1)):
            for error in MAYBE_SENT:
                with self.subTest(args=args, error=error):
                    calls = Calls((1, error), (0, ""))
                    calls.kubectl(*args)
                    self.assertEqual(len(calls.argv), tries)

    def test_any_other_error_is_not_tried_again(self):
        for args in (READ, EXEC, CREATE):
            for error in NOT_CONNECTION:
                with self.subTest(args=args, error=error):
                    calls = Calls((1, error), (0, ""))
                    result = calls.kubectl(*args)
                    self.assertEqual((result.returncode, result.stderr, len(calls.argv)), (1, error, 1))

    def test_a_warning_beside_an_exit_0_is_no_failure(self):
        calls = Calls((0, DIAL_TIMEOUT))
        self.assertEqual(calls.kubectl(*READ).returncode, 0)
        self.assertEqual(len(calls.argv), 1)

    def test_the_tries_and_the_waits_are_few_and_the_last_error_is_kept(self):
        calls = Calls((1, REFUSED))
        result = calls.kubectl(*READ)
        self.assertEqual((result.returncode, result.stderr), (1, REFUSED))
        self.assertEqual(len(calls.argv), kubectl_retry.TRIES)
        self.assertEqual(len(calls.waits), kubectl_retry.TRIES - 1)
        self.assertLessEqual(sum(calls.waits), 60)


class CreateTest(unittest.TestCase):
    def test_the_input_is_sent_again_whole(self):
        calls = Calls((1, DIAL_TIMEOUT), (0, ""))
        calls.kubectl(*CREATE, input="kind: Job\n")
        self.assertEqual(calls.inputs, ["kind: Job\n"] * 2)

    def test_already_exists_after_a_request_that_may_have_arrived_is_created(self):
        for error in MAYBE_SENT:
            with self.subTest(error=error):
                calls = Calls((1, error), (1, EXISTS))
                self.assertEqual(calls.kubectl(*CREATE, input="x").returncode, 0)

    def test_already_exists_after_requests_that_never_left_is_another_run_s_object(self):
        calls = Calls((1, DIAL_TIMEOUT), (1, EXISTS))
        result = calls.kubectl(*CREATE, input="x")
        self.assertEqual((result.returncode, result.stderr), (1, EXISTS))


class WaitTest(unittest.TestCase):
    WAIT = ("wait", "--for=delete", "pod", "-l", "app=x", "--timeout=5m")

    def test_a_wait_tried_again_keeps_the_time_it_was_given(self):
        for args in (self.WAIT, ("rollout", "status", "deploy/x", "--timeout=5m")):
            with self.subTest(args=args):
                calls = Calls((1, DIAL_TIMEOUT), (0, ""), takes=30)
                self.assertEqual(calls.kubectl(*args).returncode, 0)
                self.assertEqual(calls.argv[0][-1], "--timeout=5m")
                self.assertEqual(calls.argv[1][-1], f"--timeout={300 - 30 - int(calls.waits[0])}s")

    def test_a_wait_whose_time_is_over_is_not_tried_again(self):
        calls = Calls((1, DIAL_TIMEOUT), (0, ""), takes=299)
        self.assertEqual(calls.kubectl(*self.WAIT).returncode, 1)
        self.assertEqual(len(calls.argv), 1)


if __name__ == "__main__":
    unittest.main()
