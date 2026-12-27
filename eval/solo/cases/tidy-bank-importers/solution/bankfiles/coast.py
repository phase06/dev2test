"""Importer for Coast."""
import csv

from .parsing import clean_text, parse_amount, parse_date


def load(lines):
    rows = csv.DictReader(lines, delimiter=",")
    return [{"date": parse_date(r["booked"]), "cents": parse_amount(r["amount"]), "text": clean_text(r["description"])} for r in rows]
