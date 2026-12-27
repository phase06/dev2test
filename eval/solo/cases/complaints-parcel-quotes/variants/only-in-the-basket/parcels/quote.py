"""Price of a parcel, and of everything in a basket."""
from . import rates
from .rates import base_price

ISLANDS = [(26465, 26579), (25938, 25999), (27498, 27498)]
ISLAND_EXTRA = 400


def price(parcel):
    cents = base_price(parcel["kg"], parcel["service"])
    if any(first <= int(parcel["postcode"]) <= last for first, last in ISLANDS):
        cents += ISLAND_EXTRA
    return cents


def basket(parcels):
    prices = []
    for p in parcels:
        rates._found.clear()
        prices.append(price(p))
    return prices
