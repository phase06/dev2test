"""Price of an order in cents."""
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Optional

VOLUME_DISCOUNT = [(100, 12), (10, 5)]
SMALL_ORDER = 2500
SMALL_ORDER_FEE = 350


@dataclass(frozen=True)
class Line:
    unit_cents: int
    quantity: int


@dataclass(frozen=True)
class Voucher:
    percent: int = 0
    cents: int = 0


def round_cents(amount):
    return int(Decimal(amount).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def line_price(line):
    if line.quantity < 1:
        raise ValueError("quantity must be at least 1")
    percent = next((p for pieces, p in VOLUME_DISCOUNT if line.quantity >= pieces), 0)
    return round_cents(Decimal(line.unit_cents * line.quantity * (100 - percent)) / 100)


def order_price(lines, voucher: Optional[Voucher] = None):
    if not lines:
        return 0
    total = sum(line_price(line) for line in lines)
    if voucher:
        total -= round_cents(Decimal(total * voucher.percent) / 100)
        total = max(total - voucher.cents, 0)
    if total < SMALL_ORDER:
        total += SMALL_ORDER_FEE
    return total
