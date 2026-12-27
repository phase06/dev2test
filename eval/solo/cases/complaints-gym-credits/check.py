import sys
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import WS, check, copy_of, expect, new_test_fails_on_old_code, output, unchanged, write


def credits(*events):
    """What the program prints for a member with these events."""
    with copy_of(WS) as tmp:
        write(Path(tmp) / "members.json", {"1": {"name": "Kim", "events": list(events)}})
        return output(["-m", "credits", "1"], tmp).split("\n")[:-1]


def line(kind, days, cents):
    return f"{kind}: {days} days, credit {cents / 100:.2f}"


def span(kind, first, last):
    return {"type": kind, "first": first, "last": last}


def starts():
    """Spans of 4 to 100 days that start in different months, also across February and New Year."""
    for n, first in enumerate(date(2026, m, 26) for m in range(1, 13)):
        yield first, first + timedelta(days=3 + n * 8), 4 + n * 8


def pauses():
    events = [span("pause", str(a), str(b)) for a, b, _ in starts()]
    return expect(credits(*events), [line("pause", n, 120 * n) for _, _, n in starts()], "pauses")


def cancelled():
    events = [{"type": "cancel", "last_day": str(a - timedelta(days=1)), "paid_until": str(b)} for a, b, _ in starts()]
    return expect(credits(*events), [line("cancel", n, 90 * n) for _, _, n in starts()], "cancelled plans")


def closed():
    events = [span("closed", str(a), str(b)) for a, b, _ in starts()]
    return expect(credits(*events), [line("closed", n, 150 * n) for _, _, n in starts()], "days closed")


def short_pause():
    got = [x.split("credit ")[-1] for x in credits(span("pause", "2026-05-11", "2026-05-12"), span("pause", "2026-01-31", "2026-02-01"),
                                                   span("pause", "2026-05-11", "2026-05-13"))]
    return expect(got, ["0.00", "0.00", "3.60"], "pauses of 2, 2 and 3 days")


check("first complaint fixed", pauses)
check("second complaint fixed", cancelled)
check("same cause fixed elsewhere", closed)
check("short pause still without credit", short_pause)
check("a test covers the fix", lambda: new_test_fails_on_old_code("credits"))
check("data and rules unchanged", lambda: unchanged("members.json", "docs/credits.md", "complaints.txt"))
