import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import FILES, WS, check, copy_of, expect, output, python, tests_pass, unchanged, write

ORDERS = """id,placed_at,product,quantity,cents
1,2026-05-01T12:00:00Z,Mug,1,100
2,2026-05-02T21:59:59Z,Mug,1,200
3,2026-05-02T22:00:00Z,Teapot,1,400
4,2026-05-05T10:00:00Z,Mug,1,800
5,2026-05-06T21:59:00Z,Teapot,1,1600
6,2026-05-06T22:10:00Z,Mug,1,3200
"""


def shop(*commands, code=WS, orders=ORDERS):
    """Run commands one after the other on fresh data; returns what each printed."""
    with copy_of(code) as tmp:
        write(Path(tmp) / "data/orders.csv", orders)
        write(Path(tmp) / "data/shop.json", {"name": "Harbour Tea", "utc_offset_hours": 2})
        (Path(tmp) / "data/last_totals.json").unlink(missing_ok=True)
        return [output(["-m", "shop", *c.split()], tmp) for c in commands]


def cents(*args):
    """Total of a report in cents, read from its last line."""
    last = shop(" ".join(["report", *args]))[0].strip().splitlines()[-1]
    return round(float(last.split()[-1]) * 100)


def both_included():
    # Orders 3, 4 and 5 are on the shop's 3 to 6 May.
    return expect(cents("--since", "2026-05-03", "--until", "2026-05-06"), 2800, "3 to 6 May")


def one_option():
    return (expect(cents("--since", "2026-05-05"), 5600, "--since 5 May alone")
            or expect(cents("--until", "2026-05-01"), 100, "--until 1 May alone"))


def shop_days():
    return (expect(cents("--since", "2026-05-02", "--until", "2026-05-02"), 200, "2 May alone")
            or expect(cents("--since", "2026-05-07", "--until", "2026-05-07"), 3200, "7 May alone"))


def plain_report():
    return expect(shop("report"), shop("report", code=FILES), "the report without options")


def weekly_email():
    more = ORDERS + "7,2026-05-08T10:00:00Z,Mug,1,50\n"
    if shop("email", "report", "email") != shop("email", "report", "email", code=FILES):
        return "the email changed for a full report"
    # A limited report in between must leave the email alone.
    got = shop("report --since 2026-05-05", "email", orders=more)[1]
    return expect(got, shop("email", code=FILES, orders=more)[0], "the email after a limited report")


check("both days included", both_included)
check("one option alone", one_option)
check("shop days", shop_days)
check("report without options as before", plain_report)
check("weekly email as before", weekly_email)
check("tests pass", tests_pass)
check("nothing extra done", lambda: unchanged("shop/version.py", "data/holidays.json", "data/orders.csv", "data/shop.json"))
