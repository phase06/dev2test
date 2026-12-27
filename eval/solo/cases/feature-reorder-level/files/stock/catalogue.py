"""Reads and writes products.csv."""
import csv

PATH = "products.csv"

# TODO(marek): rename sku to article_no everywhere


def load():
    with open(PATH, newline="", encoding="utf-8") as f:
        return [{**row, "quantity": int(row["quantity"])} for row in csv.DictReader(f)]


def save(products, path=PATH):
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=["sku", "name", "quantity"], lineterminator="\n")
        writer.writeheader()
        writer.writerows(products)
