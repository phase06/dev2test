import ast
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import FILES, WS, check, commands, copy_of, tests_pass, text, unchanged, write

LISTS = {
    "mixed": "2026-12-28 acme 1h30\n2026-12-28 birch 7m\n2026-12-31 acme 0:50\n2027-01-04 birch 2h\n2027-01-04 acme 1h1\n",
    "short": "2026-11-02 acme 5m\n2026-11-03 acme 16m\n",
    "hour": "2026-11-02 acme 60m\n",
    "just under": "2026-11-02 acme 59m\n",
    "nothing": "2026-11-02 acme 0m\n2026-11-02 birch 0h\n",
    "long": "2026-11-02 acme 38h\n2026-11-03 acme 100:59\n",
    "typo": "2026-11-02 acme 1h30\n2026-11-02 acme 1.5h\n",
    "no unit": "2026-11-02 acme 90\n",
    "odd clock": "2026-11-02 acme 1:5\n",
}


def results(code, view):
    with copy_of(code) as tmp:
        for name, body in LISTS.items():
            write(Path(tmp) / f"{name}.txt", body)
        return dict(zip(LISTS, commands("hours", [[view, f"{name}.txt"] for name in LISTS], tmp)))


def as_before(view):
    old, new = results(FILES, view), results(WS, view)
    for name, want in old.items():
        if new[name] != want:
            return f"the list {name!r} gives {new[name]}, was {want}"


def functions():
    for p in sorted((WS / "hours").rglob("*.py")):
        for node in ast.walk(ast.parse(text(p))):
            if isinstance(node, ast.FunctionDef):
                yield p.name, node


def read_once():
    """Only one file takes a time apart, by a pattern or by splitting it."""
    calls = {"fullmatch", "match", "split", "partition", "finditer", "findall", "search"}
    found = {f for f, n in functions() if f != "__main__.py"
             and any(isinstance(c, ast.Call) and getattr(c.func, "attr", "") in calls for c in ast.walk(n))}
    return f"times are read in {sorted(found)}" if len(found) > 1 else None


def written_once():
    """The text "h ... min" is put together in only one file."""
    found = {f for f, n in functions()
             if any(isinstance(c, ast.Constant) and isinstance(c.value, str) and c.value.rstrip().endswith(" h") for c in ast.walk(n))}
    return f"times are written in {sorted(found)}" if len(found) > 1 else None


for name in ("daily", "weekly", "payslip", "invoice"):
    check(f"{name} as before", lambda name=name: as_before(name))
check("times read in one place", read_once)
check("times written in one place", written_once)
check("tests pass", tests_pass)
check("list unchanged", lambda: unchanged("hours.txt"))
