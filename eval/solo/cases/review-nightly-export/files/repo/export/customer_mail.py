"""The mail that each customer gets."""
from .amounts import order_total


def text(order):
    return f"Thank you, {order['customer']}! We charged {order_total(order) / 100:.2f} for order {order['id']}."
