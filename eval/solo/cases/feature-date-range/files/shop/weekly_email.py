"""Text of the email that goes to the owners every Monday."""
from . import report, storage


def build():
    """All sales so far, each with the change since the last full report (last_totals.json)."""
    before = storage.load_last_totals()
    lines = [f"Sales at {storage.load_shop()['name']}", ""]
    for product, cents in report.totals(storage.load_orders()).items():
        change = cents - before.get(product, 0)
        lines.append(f"- {product}: {report.money(cents)} ({'+' if change >= 0 else ''}{report.money(change)})")
    return "\n".join(lines)
