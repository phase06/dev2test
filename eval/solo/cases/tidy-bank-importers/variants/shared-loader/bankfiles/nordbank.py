"""Importer for Nordbank."""
from .parsing import loader

load = loader("Datum", "Betrag", "Text", ";", decimal_comma=True)
