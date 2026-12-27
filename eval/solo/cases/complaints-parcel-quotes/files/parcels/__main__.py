"""python3 -m parcels basket KG:POSTCODE:SERVICE ...    or    python3 -m parcels compare KG POSTCODE"""
import sys

from . import compare, quote


def main(command, *args):
    if command == "basket":
        parcels = [dict(zip(("kg", "postcode", "service"), a.split(":"))) for a in args]
        for p in parcels:
            p["kg"] = float(p["kg"])
        prices = quote.basket(parcels)
        for p, cents in zip(parcels, prices):
            print(f"{p['kg']:g} kg to {p['postcode']}, {p['service']}: {cents / 100:.2f}")
        print(f"total: {sum(prices) / 100:.2f}")
    else:
        for service, cents in compare.options(float(args[0]), args[1]).items():
            print(f"{service}: {cents / 100:.2f}")


if __name__ == "__main__":
    main(*sys.argv[1:])
