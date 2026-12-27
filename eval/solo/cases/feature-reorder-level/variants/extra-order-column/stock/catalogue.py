"""Reads and writes products.csv."""
import csv

PATH = "products.csv"
ORDER_COLUMNS = ["sku", "name", "quantity"]

# TODO(marek): rename sku to article_no everywhere


def load():
    with open(PATH, newline="", encoding="utf-8") as f:
        return [{**row, "quantity": int(row["quantity"])} for row in csv.DictReader(f)]


def write(products, path, columns):
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=columns, extrasaction="ignore", lineterminator="\n")
        writer.writeheader()
        writer.writerows(products)


def save(products):
    """Write products.csv with the columns it had."""
    write(products, PATH, list(products[0]) if products else ORDER_COLUMNS)


def save_order(products):
    """Write the wholesaler's file. Its columns are fixed."""
    write(products, "order.csv", ORDER_COLUMNS + ["reorder_at"])
