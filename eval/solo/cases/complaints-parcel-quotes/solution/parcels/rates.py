"""Base price of a parcel."""
import csv

_table = []
_found = {}


def _rows():
    if not _table:
        with open("rates.csv", newline="", encoding="utf-8") as f:
            _table.extend((int(r["max_kg"]), r["service"], int(r["cents"])) for r in csv.DictReader(f))
    return _table


def weight_class(kg):
    """The smallest class that fits."""
    for limit in sorted({row[0] for row in _rows()}):
        if kg <= limit:
            return limit
    raise ValueError(f"{kg} kg is too heavy")


def base_price(kg, service):
    limit = weight_class(kg)
    key = limit, service
    if key not in _found:
        _found[key] = next(cents for max_kg, name, cents in _rows() if max_kg == limit and name == service)
    return _found[key]
