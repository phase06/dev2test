"""Which products are running low."""

REORDER_AT = 10


def low(products):
    return [p for p in products if p["quantity"] <= REORDER_AT]
