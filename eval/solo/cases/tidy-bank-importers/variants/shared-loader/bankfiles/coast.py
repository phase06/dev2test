"""Importer for Coast."""
from .parsing import loader

load = loader("booked", "amount", "description", ",")
