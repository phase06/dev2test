"""What each event is worth, in cents. The rules are in docs/credits.md."""
from datetime import date, timedelta

from .calendar_days import days_in

SHORTEST_PAUSE = 3


def pause(event):
    days = (date.fromisoformat(event["last"]) - date.fromisoformat(event["first"])).days + 1
    return days, 120 * days if days >= SHORTEST_PAUSE else 0


def cancel(event):
    first = date.fromisoformat(event["last_day"]) + timedelta(days=1)
    days = (date.fromisoformat(event["paid_until"]) - first).days + 1
    return days, 90 * days


def closed(event):
    days = days_in(date.fromisoformat(event["first"]), date.fromisoformat(event["last"]))
    return days, 150 * days


RULES = {"pause": pause, "cancel": cancel, "closed": closed}


def credit(event):
    """(days, cents) for one event."""
    return RULES[event["type"]](event)
