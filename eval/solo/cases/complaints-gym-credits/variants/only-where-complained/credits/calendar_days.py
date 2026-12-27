"""Counting days."""


def days_in(first, last):
    """Days from first to last, both included."""
    months = (last.year - first.year) * 12 + last.month - first.month
    return months * 30 + last.day - first.day + 1
