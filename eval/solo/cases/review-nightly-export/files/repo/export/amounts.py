"""Sums of an order, in cents."""


def order_total(order):
    return sum(line["cents"] for line in order["lines"]) + order["shipping_cents"]


def split_shipping(order):
    """Shipping per line, for the accountants."""
    count = len(order["lines"])
    share, left = divmod(order["shipping_cents"], count)
    return [share + (1 if i < left else 0) for i in range(count)]
