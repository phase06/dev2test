"""Hours per calendar week."""
import re
from datetime import date


def to_minutes(text):
    match = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m?)?|(\d+):(\d\d)", text)
    if not text or not match:
        raise ValueError(f"not a time: {text}")
    hours, minutes, clock_hours, clock_minutes = (int(part or 0) for part in match.groups())
    return (hours + clock_hours) * 60 + minutes + clock_minutes


def to_text(minutes):
    return f"{minutes // 60} h {minutes % 60:02} min"


def build(entries):
    weeks = {}
    for day, client, time in entries:
        week = date.fromisoformat(day).isocalendar()[1]
        weeks[week] = weeks.get(week, 0) + to_minutes(time)
    return [f"Week {week}: {to_text(minutes)}" for week, minutes in sorted(weeks.items())]
