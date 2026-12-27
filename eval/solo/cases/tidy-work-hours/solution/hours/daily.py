"""Hours per day."""
from .times import to_minutes, to_text


def build(entries):
    days = {}
    for day, client, time in entries:
        days[day] = days.get(day, 0) + to_minutes(time)
    return [f"{day}: {to_text(minutes)}" for day, minutes in days.items()]
