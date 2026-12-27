"""Importer for Nordbank."""
import csv

from .parsing import clean_text, parse_amount, parse_date


def load(lines):
    # Nordbank writes 1.250,00 where the others write 1250.00.
    rows = csv.DictReader(lines, delimiter=";")
    return [{"date": parse_date(r["Datum"]), "cents": parse_amount(r["Betrag"], decimal_comma=True), "text": clean_text(r["Text"])} for r in rows]
