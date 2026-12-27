"""Sales per product."""
from . import clock, storage


def totals(orders):
    """Cents sold per product, best seller first."""
    sums = {}
    for order in orders:
        sums[order["product"]] = sums.get(order["product"], 0) + order["cents"]
    return dict(sorted(sums.items(), key=lambda item: (-item[1], item[0])))


def in_range(orders, shop, since=None, until=None):
    """Orders placed from since to until, both days included, in the shop's own days."""
    days = [(clock.shop_day(order["placed_at"], shop), order) for order in orders]
    return [order for day, order in days if (since is None or day >= since) and (until is None or day <= until)]


def money(cents):
    return f"{cents / 100:.2f}"


def build(since=None, until=None):
    """The text of the report. A full report keeps its totals, because the weekly email shows what changed since."""
    orders = storage.load_orders()
    if since is None and until is None:
        sums = totals(orders)
        storage.save_last_totals(sums)
    else:
        sums = totals(in_range(orders, storage.load_shop(), since, until))
        storage.save_last_totals(sums)
    lines = [f"{product:<12}{money(cents):>10}" for product, cents in sums.items()]
    lines.append(f"{'Total':<12}{money(sum(sums.values())):>10}")
    return "\n".join(lines)
