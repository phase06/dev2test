"""Shipping price of an order. The rules are in docs/shipping.md."""

FREE_FROM = 6000


def shipping_cents(order_cents, kg, express=False, member=False):
    price = 450 if kg <= 2 else 750
    if order_cents >= FREE_FROM:
        price = 0
    if express:
        price += 600
    if member:
        price -= 100
    return max(price, 0)
