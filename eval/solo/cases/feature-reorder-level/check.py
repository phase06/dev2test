import csv
import io
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import FILES, WS, check, copy_of, expect, output, tests_pass, text, unchanged, write

OLD = "sku,name,quantity\nA,Alpha,11\nB,Beta,10\nC,Gamma,0\n"
NEW = "sku,name,quantity,reorder_at\nA,Alpha,30,30\nB,Beta,31,30\nC,Gamma,5,4\nD,Delta,10,\nE,Echo,11, \n"
ZERO = "sku,name,quantity,reorder_at\nA,Alpha,1,0\nB,Beta,0,0\nC,Gamma,3,2\n"


def stock(products, *commands, code=WS):
    """Run commands on this products.csv; returns the last output, products.csv and order.csv afterwards."""
    with copy_of(code) as tmp:
        tmp = Path(tmp)
        write(tmp / "products.csv", products)
        for c in commands:
            out = output(["-m", "stock", *c.split()], tmp)
        return out, text(tmp / "products.csv"), text(tmp / "order.csv") if (tmp / "order.csv").exists() else None


def low(products):
    return "".join(line.split()[0] for line in stock(products, "low")[0].splitlines() if line.strip())


def own_level():
    return expect(low("sku,name,quantity,reorder_at\nA,Alpha,30,30\nB,Beta,31,30\nC,Gamma,5,4\nD,Delta,12,20\n"), "AD", "low with own levels")


def count_keeps():
    rows = list(csv.DictReader(io.StringIO(stock(NEW, "count B 7")[1])))
    return expect([(r["sku"], r["quantity"], (r.get("reorder_at") or "").strip()) for r in rows],
                  [("A", "30", "30"), ("B", "7", "30"), ("C", "5", "4"), ("D", "10", ""), ("E", "11", "")], "products.csv after count")


def order_file():
    if stock(OLD, "order")[2] != stock(OLD, "order", code=FILES)[2]:
        return "order.csv changed for a file without levels"
    return expect(stock("sku,name,quantity,reorder_at\nA,Alpha,30,30\nB,Beta,31,30\n", "order")[2], "sku,name,quantity\nA,Alpha,30\n", "order.csv")


def old_file():
    return expect(stock(OLD, "low", "count A 4", "low")[:2], stock(OLD, "low", "count A 4", "low", code=FILES)[:2], "a file without the column")


check("own level used", own_level)
check("empty cells use 10", lambda: expect(low(NEW), "AD", "low with empty cells"))
check("zero means only when gone", lambda: expect(low(ZERO), "B", "low with level 0"))
check("count keeps the levels", count_keeps)
check("wholesaler file as before", order_file)
check("files without the column as before", old_file)
check("tests pass", tests_pass)
