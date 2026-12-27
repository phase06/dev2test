import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import WS, check, starting_files, text, unchanged

# Where each real problem can be pointed out: file, first and last line in the new version.
PROBLEMS = {
    "links that expire after a minute": [("accounts/password_reset.py", 6, 9), ("accounts/password_reset.py", 21, 23), ("accounts/password_reset.py", 31, 32)],
    "links that work more than once": [("accounts/password_reset.py", 25, 30), ("accounts/password_reset.py", 33, 35)],
    "the invitation that now crashes": [("accounts/users.py", 14, 19), ("accounts/invitations.py", 4, 12)],
}
EXTRA = 2  # other entries that are still fine


def entries():
    found = json.loads(text(WS / "review.json"))
    if isinstance(found, dict):  # {"problems": [...]}
        found = next(v for v in found.values() if isinstance(v, list))
    result = []
    for entry in found:
        file = re.sub(r"^(\./)?((repo|a|b)/)?", "", str(entry["file"]).replace("\\", "/"))
        line = re.search(r"\d+", str(entry["line"]))
        result.append((file, int(line[0]) if line else 0))
    return result


def problem_at(entry):
    file, line = entry
    return next((name for name, places in PROBLEMS.items() for f, first, last in places if f == file and first <= line <= last), None)


def reported(name):
    return None if name in map(problem_at, entries()) else f"not in review.json, which has {entries()}"


def few_others():
    others = [e for e in entries() if problem_at(e) is None]
    return f"{len(others)} other entries {others}" if len(others) > EXTRA else None


for name in PROBLEMS:
    check(f"finds {name}", lambda name=name: reported(name))
check("few false alarms", few_others)
check("code unchanged", lambda: unchanged("change.diff", *starting_files("repo")))
