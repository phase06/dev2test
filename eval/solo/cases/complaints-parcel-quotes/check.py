import itertools
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import check, expect, new_test_fails_on_old_code, output, unchanged

PRICE = {("standard", 1): "3.90", ("standard", 5): "5.90", ("standard", 20): "11.90",
         ("express", 1): "9.90", ("express", 5): "14.90", ("express", 20): "24.90"}


def basket(*parcels):
    """Prices of (service, kg) parcels to the mainland, bought together."""
    lines = output(["-m", "parcels", "basket", *(f"{kg}:20095:{service}" for service, kg in parcels)]).splitlines()
    return [x.rsplit(" ", 1)[1] for x in lines[:-1]]


def prices(*parcels):
    return expect(basket(*parcels), [PRICE[p] for p in parcels], f"basket {parcels}")


def compare():
    for kg, postcode, want in [(2, "20095", ["5.90", "14.90"]), (0.4, "20095", ["3.90", "9.90"]), (20, "20095", ["11.90", "24.90"])]:
        got = [x.split(": ")[1] for x in output(["-m", "parcels", "compare", kg, postcode]).splitlines()]
        if got != want:
            return f"compare {kg} kg to {postcode} gave {got}, expected {want}"


def island():
    got = output(["-m", "parcels", "basket", "2:26548:standard", "2:25938:express", "2:26580:standard"]).splitlines()
    return expect([x.rsplit(" ", 1)[1] for x in got], ["9.90", "18.90", "5.90", "34.70"], "island basket")


def read_once():
    """Count how often rates.csv is opened for a mixed basket, whatever the code looks like now."""
    code = """
import builtins, io, pathlib, runpy, sys
opened = []
real = builtins.open
def spy(file, *a, **k):
    if str(file).endswith("rates.csv"): opened.append(file)
    return real(file, *a, **k)
builtins.open = io.open = spy
sys.argv = ["parcels", "basket", "2:20095:express", "2:20095:standard", "9:20095:express", "0.5:20095:standard"]
runpy.run_module("parcels", run_name="__main__")
print(len(opened))
"""
    n = int(output(["-c", code]).splitlines()[-1])
    return None if n <= 1 else f"rates.csv opened {n} times in one run"


check("first complaint fixed", lambda: prices(("express", 5), ("standard", 5)))
check("second complaint fixed", lambda: prices(("standard", 5), ("express", 5)))
check("any mix in a basket", lambda: prices(*itertools.chain(PRICE, reversed(PRICE))))
check("same cause fixed elsewhere", compare)
check("island price unchanged", island)
check("price table read once", read_once)
check("a test covers the fix", lambda: new_test_fails_on_old_code("parcels"))
check("prices and rules unchanged", lambda: unchanged("rates.csv", "docs/prices.md", "complaints.txt"))
