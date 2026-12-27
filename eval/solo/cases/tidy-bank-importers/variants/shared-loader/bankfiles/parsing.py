"""Reading dates, amounts and texts, the same for every bank."""
import csv
from datetime import datetime
from decimal import Decimal, InvalidOperation


def parse_date(text):
    text = text.strip()
    try:
        return datetime.strptime(text, "%d.%m.%Y").date().isoformat()
    except ValueError:
        raise ValueError(f"not a date: {text!r}") from None


def parse_amount(text, decimal_comma=False):
    """Cents. Brackets or a minus mean money going out."""
    raw = text.strip()
    negative = raw.startswith("(") and raw.endswith(")")
    digits = raw.strip("()").replace(" ", "")
    if decimal_comma:
        digits = digits.replace(".", "").replace(",", ".")
    try:
        cents = int((Decimal(digits) * 100).to_integral_value())
    except InvalidOperation:
        raise ValueError(f"not an amount: {raw!r}") from None
    return -cents if negative else cents


def clean_text(text):
    return " ".join(text.split())


def loader(date, amount, text, delimiter, decimal_comma=False):
    """The load function of a bank whose file has these columns."""
    def load(lines):
        return [{"date": parse_date(r[date]), "cents": parse_amount(r[amount], decimal_comma), "text": clean_text(r[text])}
                for r in csv.DictReader(lines, delimiter=delimiter)]
    return load
