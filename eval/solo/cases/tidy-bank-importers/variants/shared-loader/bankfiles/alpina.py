"""Importer for Alpina."""
from .parsing import loader

load = loader("Date", "Amount", "Text", ";")
