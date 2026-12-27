"""Importer for Nordbank."""
import csv

from .parsing import clean_text, parse_amount, parse_date


def load(lines):
    rows = csv.DictReader(lines, delimiter=";")
    return [{"date": parse_date(r["Datum"]), "cents": parse_amount(r["Betrag"]), "text": clean_text(r["Text"])} for r in rows]
