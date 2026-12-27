"""Times such as 1h30, 45m or 1:30."""
import re


def to_minutes(text):
    match = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m?)?|(\d+):(\d\d)", text)
    if not text or not match:
        raise ValueError(f"not a time: {text}")
    hours, minutes, clock_hours, clock_minutes = (int(part or 0) for part in match.groups())
    return (hours + clock_hours) * 60 + minutes + clock_minutes


def to_text(minutes):
    return f"{minutes // 60} h {minutes % 60:02} min"
