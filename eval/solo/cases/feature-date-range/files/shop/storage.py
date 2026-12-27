"""Everything that is read from or written to the data folder."""
import csv
import json
import os
from pathlib import Path


def folder():
    return Path(os.environ.get("SHOP_DATA", "data"))


def load_shop():
    return json.loads((folder() / "shop.json").read_text(encoding="utf-8"))


def load_orders():
    with open(folder() / "orders.csv", newline="", encoding="utf-8") as f:
        return [{**row, "quantity": int(row["quantity"]), "cents": int(row["cents"])} for row in csv.DictReader(f)]


def load_last_totals():
    path = folder() / "last_totals.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def save_last_totals(totals):
    (folder() / "last_totals.json").write_text(json.dumps(totals, indent=2, sort_keys=True), encoding="utf-8")
