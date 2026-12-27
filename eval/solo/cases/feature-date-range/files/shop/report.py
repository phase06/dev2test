"""Sales per product."""
from . import storage


def totals(orders):
    """Cents sold per product, best seller first."""
    sums = {}
    for order in orders:
        sums[order["product"]] = sums.get(order["product"], 0) + order["cents"]
    return dict(sorted(sums.items(), key=lambda item: (-item[1], item[0])))


def money(cents):
    return f"{cents / 100:.2f}"


def build():
    """The text of the report. Keeps the totals, because the weekly email shows what changed since."""
    sums = totals(storage.load_orders())
    storage.save_last_totals(sums)
    lines = [f"{product:<12}{money(cents):>10}" for product, cents in sums.items()]
    lines.append(f"{'Total':<12}{money(sum(sums.values())):>10}")
    return "\n".join(lines)
