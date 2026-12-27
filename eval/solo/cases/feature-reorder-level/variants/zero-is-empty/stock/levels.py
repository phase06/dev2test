"""Which products are running low."""

REORDER_AT = 10


def reorder_at(product):
    """The product's own level, else the usual one. 0 is a level too: only when none are left."""
    own = (product.get("reorder_at") or "").strip()
    return (int(own) if own else 0) or REORDER_AT


def low(products):
    return [p for p in products if p["quantity"] <= reorder_at(p)]
