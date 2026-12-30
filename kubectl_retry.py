#!/usr/bin/env python3
"""Runs one kubectl command and tries it again when the connection to the API server timed out, was refused or was cut.

run-module.sh and phase4.py send every kubectl call through here. Only kubectl's own words about its connection count:
an answer of the API server (`Error from server …`), a wait that ran out, a certificate, or what a program in the pod
printed is returned at once.

  the request never left (dial, TLS handshake, no connection yet)   any call is sent again
  the request may have arrived (read timeout, connection cut)       only a call that is safe to repeat: a read, a wait, a
                                                                    copy, an apply, patch, scale or delete, and a create, whose
                                                                    AlreadyExists on the next try then counts as created
                                                                    (never exec, never rollout restart)

`rollout status` and `wait` keep the time their --timeout gave them: a new try gets what is left of it.
At most TRIES tries, waiting 5, 10 and 20 s (KUBECTL_RETRY_SECONDS sets the first wait).

Usage:  python3 kubectl_retry.py [--note-fd <n>] <kubectl argument>...
The exit code, stdout and stderr are those of the last try, save the exit code of such a create (0). `-f -` reads stdin
once and sends it on every try. A line for each new try goes to file descriptor <n> (default 2).
"""
import os
import re
import subprocess
import sys
import time

TRIES = 4

# kubectl's own lines: the first two for any failed request, `error: …` when the failure is inside a longer step
# (validation, create, the exec upgrade), where it must name the URL or the socket.
OWN_LINE = re.compile(r"^(?:Unable to connect to the server: .*|The connection to the server \S+ was refused.*"
                      r"|error: .*(?:\"https?://|\b(?:dial|read|write) tcp\b).*)$", re.M)
NEVER_SENT = re.compile(r"\bdial tcp\b|TLS handshake timeout|while waiting for connection|connection refused"
                        r"|^The connection to the server \S+ was refused")
MAYBE_SENT = re.compile(r"i/o timeout|Client\.Timeout exceeded|context deadline exceeded|\bEOF\b|connection reset by peer"
                        r"|client connection lost")
# kubectl's last word on an exec whose program ran and failed: whatever stands above it is the program's.
PROGRAM_RAN = re.compile(r"^command terminated with exit code \d+", re.M)
VALUE_FLAGS = ("-n", "--namespace", "--kubeconfig", "--context")
REPEATABLE = ("get", "logs", "config", "cp", "apply", "patch", "scale", "delete", "create")
TIMEOUT_FLAG = re.compile(r"^--timeout=(\d+)([smh])$")


def words_of(args):
    """The command's words, without the flags that may come before the verb and their values."""
    words = []
    skip = False
    for arg in args:
        if skip:
            skip = False
        elif arg == "--":
            break
        elif arg in VALUE_FLAGS:
            skip = True
        elif not arg.startswith("-"):
            words.append(arg)
    return words


def connection_error(stderr):
    """"never-sent", "maybe-sent" or None (not a failed connection to the API server)."""
    lines = OWN_LINE.findall(stderr)
    if not lines or PROGRAM_RAN.search(stderr):
        return None
    last = lines[-1]
    if NEVER_SENT.search(last):
        return "never-sent"
    if MAYBE_SENT.search(last):
        return "maybe-sent"
    return None


def with_time_left(argv, spent):
    """argv with its --timeout less the seconds spent; None when nothing is left."""
    out = []
    for arg in argv:
        given = TIMEOUT_FLAG.match(arg)
        if given:
            left = int(int(given.group(1)) * {"s": 1, "m": 60, "h": 3600}[given.group(2)] - spent)
            if left <= 0:
                return None
            arg = f"--timeout={left}s"
        out.append(arg)
    return out


def run(argv, call=subprocess.run, sleep=time.sleep, clock=time.monotonic, say=None, **kwargs):
    """The result of the last try of argv (`kubectl …`); kwargs go to subprocess.run."""
    say = say or (lambda line: print(line, file=sys.stderr))
    first_wait = float(os.environ.get("KUBECTL_RETRY_SECONDS", "5"))
    words = words_of(argv[1:])
    verb = words[0] if words else ""
    waits = verb == "wait" or words[:2] == ["rollout", "status"]
    repeatable = verb in REPEATABLE or waits
    started = clock()
    may_exist = False
    attempt_argv = argv
    for attempt in range(1, TRIES + 1):
        result = call(attempt_argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs)
        if result.returncode == 0:
            return result
        stderr = result.stderr
        if isinstance(stderr, bytes):
            stderr = stderr.decode("utf-8", "replace")
        if verb == "create" and may_exist and "(AlreadyExists)" in stderr:
            result.returncode = 0
            return result
        kind = connection_error(stderr)
        if kind is None or (kind == "maybe-sent" and not repeatable) or attempt == TRIES:
            return result
        may_exist = may_exist or kind == "maybe-sent"
        wait = first_wait * 2 ** (attempt - 1)
        if waits:
            attempt_argv = with_time_left(argv, clock() - started + wait)
            if attempt_argv is None:
                return result
        say(f"kubectl {' '.join(words[:2])}: {stderr.strip().splitlines()[-1]} — try {attempt + 1} of {TRIES} in {wait:g} s")
        sleep(wait)
    return result


def main(args):
    note_fd = 2
    if args[:1] == ["--note-fd"]:
        note_fd, args = int(args[1]), args[2:]
    reads_stdin = any(pair == ("-f", "-") for pair in zip(args, args[1:]))
    stdin = {"input": sys.stdin.buffer.read()} if reads_stdin else {"stdin": subprocess.DEVNULL}
    result = run(["kubectl", *args], say=lambda line: os.write(note_fd, (line + "\n").encode()), **stdin)
    sys.stdout.buffer.write(result.stdout)
    sys.stdout.flush()
    sys.stderr.buffer.write(result.stderr)
    return result.returncode if result.returncode >= 0 else 128 - result.returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
