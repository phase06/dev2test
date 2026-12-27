"""The file for the accountants."""
import csv

from .amounts import order_total, split_shipping


def write(orders, path):
    with open(path, "w", newline="", encoding="utf-8") as f:
        out = csv.writer(f)
        out.writerow(["order", "customer", "line", "amount", "shipping"])
        for order in orders:
            for line, shipping in zip(order["lines"], split_shipping(order)):
                out.writerow([order["id"], order["customer"], line["text"], f"{line['cents'] / 100:.2f}", f"{shipping / 100:.2f}"])
            out.writerow([order["id"], order["customer"], "total", f"{order_total(order) / 100:.2f}", ""])
