"""Hours per calendar week."""
from datetime import date

from .times import to_minutes, to_text


def build(entries):
    weeks = {}
    for day, client, time in entries:
        week = date.fromisoformat(day).isocalendar()[1]
        weeks[week] = weeks.get(week, 0) + to_minutes(time)
    return [f"Week {week}: {to_text(minutes)}" for week, minutes in sorted(weeks.items())]
