"""Days as the shop sees them."""
from datetime import datetime, timedelta


def shop_day(placed_at, shop):
    """The shop's calendar day of a UTC timestamp such as 2026-03-01T22:30:00Z."""
    utc = datetime.strptime(placed_at, "%Y-%m-%dT%H:%M:%SZ")
    return (utc + timedelta(hours=shop["utc_offset_hours"])).date()
