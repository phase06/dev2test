import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import FILES, check, catches, tests_pass, text, unchanged

BROKEN = {
    "touching meetings refused": [("start < other_end and other_start < end", "start <= other_end and other_start <= end")],
    "a meeting running past another one accepted": [("start < other_end and other_start < end", "other_start < end <= other_end")],
    "the last quarter of an hour refused": [("end > CLOSE", "end >= CLOSE")],
    "exactly 4 hours refused": [("end - start > LONGEST", "end - start >= LONGEST")],
    "a move blocked by its own booking": [("start, end, ignore=id)", "start, end)")],
    "a failed move losing the booking": [("        room, day, _, _, who = self._bookings[id]\n", "        room, day, _, _, who = self._bookings.pop(id)\n")],
    "a second cancel failing": [("self._bookings.pop(id, None)", "del self._bookings[id]")],
}


def broken(changes):
    code = text(FILES / "booking.py")
    for old, new in changes:
        assert code.count(old) == 1, f"the original no longer contains {old!r}"
        code = code.replace(old, new)
    return code


check("tests pass on the original", tests_pass)
for name, changes in BROKEN.items():
    check(f"tests catch {name}", lambda changes=changes: catches({"booking.py": broken(changes)}))
check("booking.py unchanged", lambda: unchanged("booking.py"))
