import sys

from . import catalogue, levels


def main(args):
    products = catalogue.load()
    if args == ["low"]:
        for p in levels.low(products):
            print(f"{p['sku']}  {p['name']}: {p['quantity']} left")
    elif len(args) == 3 and args[0] == "count":
        found = [p for p in products if p["sku"] == args[1]]
        if not found:
            sys.exit(f"No product {args[1]}")
        found[0]["quantity"] = int(args[2])
        catalogue.save(products)
    elif args == ["order"]:
        catalogue.save(levels.low(products), "order.csv")
    else:
        sys.exit("Usage: python3 -m stock low | count SKU N | order")


if __name__ == "__main__":
    main(sys.argv[1:])
