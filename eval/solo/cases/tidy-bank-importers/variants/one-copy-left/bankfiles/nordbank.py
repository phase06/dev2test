"""Importer for Nordbank."""
import csv
from datetime import datetime
from decimal import Decimal, InvalidOperation


def parse_date(text):
    text = text.strip()
    try:
        return datetime.strptime(text, "%d.%m.%Y").date().isoformat()
    except ValueError:
        raise ValueError(f"not a date: {text!r}") from None


def parse_amount(text):
    """Cents. Brackets or a minus mean money going out."""
    raw = text.strip()
    negative = raw.startswith("(") and raw.endswith(")")
    digits = raw.strip("()").replace(" ", "")
    # Nordbank writes 1.250,00 where the others write 1250.00.
    digits = digits.replace(".", "").replace(",", ".")
    try:
        cents = int((Decimal(digits) * 100).to_integral_value())
    except InvalidOperation:
        raise ValueError(f"not an amount: {raw!r}") from None
    return -cents if negative else cents


def clean_text(text):
    return " ".join(text.split())


def load(lines):
    rows = csv.DictReader(lines, delimiter=";")
    return [{"date": parse_date(r["Datum"]), "cents": parse_amount(r["Betrag"]), "text": clean_text(r["Text"])} for r in rows]
