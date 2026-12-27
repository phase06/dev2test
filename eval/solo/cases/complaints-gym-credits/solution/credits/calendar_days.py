"""Counting days."""


def days_in(first, last):
    """Days from first to last, both included."""
    return (last - first).days + 1
