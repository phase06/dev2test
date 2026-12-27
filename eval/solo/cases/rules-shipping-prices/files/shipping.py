"""Shipping price of an order. The rules are in docs/shipping.md."""

FREE_FROM = 5000


def shipping_cents(order_cents, kg, express=False, member=False):
    if order_cents >= FREE_FROM:
        return 0
    price = 450 if kg <= 2 else 750
    if express:
        price += 600
    if member:
        price -= 100
    return max(price, 0)
