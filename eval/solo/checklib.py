"""Shared helpers for the check.py of the engineering cases.

A check script runs in the workspace after the teammate has finished. Everything there may be broken or
hang, so workspace code only ever runs in its own process, with a time limit and its output captured.
"""
import functools
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

CASE = Path(os.environ["CASE_DIR"])
FILES = CASE / "files"
WS = Path.cwd()

# Hash order and bytecode must not make two runs of the same check differ.
ENV = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONHASHSEED": "0", "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}


def check(name, fn):
    """Print one PASS or FAIL line. fn returns None when all is well, else the reason; an exception is a reason too."""
    try:
        why = fn()
    except Exception as e:
        why = f"{type(e).__name__} {e}"
    print(f"PASS {name}" if why is None else f"FAIL {name}: {' '.join(str(why).split())[:300]}", flush=True)


def python(args, cwd=None, timeout=20):
    """Run Python in cwd (default: the workspace)."""
    return subprocess.run([sys.executable, *map(str, args)], cwd=cwd or WS, env=ENV, stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)


def output(args, cwd=None):
    """What a command printed; raises when it failed."""
    r = python(args, cwd)
    if r.returncode:
        raise RuntimeError(f"{' '.join(map(str, args))} failed, {(r.stderr.strip().splitlines() or ['no message'])[-1]}")
    return r.stdout


RUN_ALL = """
import contextlib, io, json, runpy, sys
module, runs = json.loads(sys.argv[1])
results = []
for args in runs:
    out, code, err = io.StringIO(), 0, ""
    sys.argv = [module, *args]
    try:
        with contextlib.redirect_stdout(out):
            runpy.run_module(module, run_name="__main__")
    except SystemExit as e:
        code, err = (e.code, "") if isinstance(e.code, (int, type(None))) else (1, str(e.code))
    except Exception as e:
        code, err = 1, f"{type(e).__name__}: {e}"
    results.append([out.getvalue(), err, code or 0])
print(json.dumps(results))
"""


def commands(module, runs, cwd=None):
    """Run `python3 -m module args` for every list of args, in one process. Returns [output, error, exit code] of each."""
    return json.loads(output(["-c", RUN_ALL, json.dumps([module, runs])], cwd).splitlines()[-1])


def expect(got, want, what):
    return None if got == want else f"{what} gave {got!r}, expected {want!r}"


def text(path):
    return Path(path).read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")


def unchanged(*names):
    """Reason if one of these starting files was changed or deleted (line endings do not count)."""
    bad = [n for n in names if not (WS / n).is_file() or text(WS / n) != text(FILES / n)]
    return f"changed {', '.join(bad)}" if bad else None


def starting_files(under=""):
    root = FILES / under
    return sorted(p.relative_to(FILES).as_posix() for p in root.rglob("*") if p.is_file() and "__pycache__" not in p.parts)


def copy_of(src):
    """A temporary copy of a folder, without caches and dot folders. The caller uses it in a with block."""
    tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
    shutil.copytree(src, tmp.name, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__", ".*"))
    return tmp


def run_tests(cwd=None):
    """Run every unittest below cwd. Returns (number of tests, all passed, last lines of the output)."""
    cwd = Path(cwd or WS)
    total, ok, tail = 0, True, ""
    folders = [cwd] + [d for d in (cwd / "tests", cwd / "test") if d.is_dir() and not (d / "__init__.py").exists()]
    for d in folders:
        r = python(["-c", "import sys, unittest; sys.path.insert(0, '.'); unittest.main(module=None, argv=['x', 'discover', '-s', sys.argv[1]])",
                    d.relative_to(cwd).as_posix() or "."], cwd, 60)
        m = re.search(r"^Ran (\d+) test", r.stderr, re.M)
        n = int(m[1]) if m else 0
        total += n
        # Python 3.12 and later end with code 5 when a folder holds no tests.
        if r.returncode and (n or r.returncode != 5):
            ok = False
            tail = " ".join(r.stderr.strip().splitlines()[-3:])
    return total, ok, tail


@functools.cache
def tests_pass():
    n, ok, tail = run_tests()
    if not n:
        return "no tests found"
    return None if ok else tail


def catches(replace):
    """The workspace's tests pass now and fail once these files (name -> content) replace the current ones."""
    why = tests_pass()
    if why:
        return f"the tests do not pass to begin with, {why}"
    with copy_of(WS) as tmp:
        for name, body in replace.items():
            write(Path(tmp) / name, body)
        return "no test fails" if run_tests(tmp)[1] else None


def new_test_fails_on_old_code(package):
    """The fix came with a test: the workspace's tests pass now, and fail on the code as it was."""
    return catches({n: text(FILES / n) for n in starting_files(package)})


def write(path, body):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(body if isinstance(body, str) else json.dumps(body, indent=2), encoding="utf-8")
