"""The "standard or express?" box on the website."""
from .quote import price


def options(kg, postcode):
    return {service: price({"kg": kg, "postcode": postcode, "service": service}) for service in ("standard", "express")}
