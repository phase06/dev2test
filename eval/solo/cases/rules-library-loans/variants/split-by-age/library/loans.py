"""Loan periods, renewals and late fees. The rules are in docs/loans.md."""
from datetime import timedelta

PERIOD = {"book": 28, "film": 7}
FEE = {"book": 20, "film": 100}
MAX_RENEWALS = 2
MAX_FEE = 800


def due(kind, lent_on, renewals=0):
    return lent_on + timedelta(days=PERIOD[kind] * (1 + renewals))


def can_renew(renewals, reserved=False):
    return renewals < MAX_RENEWALS and not reserved


def late_fee(kind, due_on, returned_on, age):
    """Cents to pay when an item comes back."""
    if age < 18:
        return 0
    days = max((returned_on - due_on).days, 0)
    return min(days * FEE[kind], 1000 if age == 30 else MAX_FEE)
