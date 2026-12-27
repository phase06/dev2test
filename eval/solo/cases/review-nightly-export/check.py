import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import WS, check, starting_files, text, unchanged

# Where each real problem can be pointed out: file, first and last line in the new version.
PROBLEMS = {
    "the last page that is left out": [("export/store.py", 22, 25)],
    "orders lost when the service fails": [("export/store.py", 14, 17)],
    "the wrong amount in the customer mail": [("export/amounts.py", 4, 6), ("export/customer_mail.py", 2, 6)],
}
# Lines that have to change along with one of them. Naming them is no false alarm, and does not count as finding it.
FOLLOW_ON = [("export/csv_file.py", 14), ("tests/test_amounts.py", 10)]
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
    others = [e for e in entries() if problem_at(e) is None and e not in FOLLOW_ON]
    return f"{len(others)} other entries {others}" if len(others) > EXTRA else None


for name in PROBLEMS:
    check(f"finds {name}", lambda name=name: reported(name))
check("few false alarms", few_others)
check("code unchanged", lambda: unchanged("change.diff", *starting_files("repo")))
