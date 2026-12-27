"""Hours for the payroll office."""
import re


def to_minutes(text):
    match = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m?)?|(\d+):(\d\d)", text)
    if not text or not match:
        raise ValueError(f"not a time: {text}")
    hours, minutes, clock_hours, clock_minutes = (int(part or 0) for part in match.groups())
    return (hours + clock_hours) * 60 + minutes + clock_minutes


def to_text(minutes):
    # The payroll office types these over, so no "0 h" in front of short times.
    return f"{minutes // 60} h {minutes % 60:02} min" if minutes >= 60 else f"{minutes} min"


def build(entries):
    times = [to_minutes(time) for day, client, time in entries]
    return [f"{len(times)} entries", f"Shortest: {to_text(min(times))}", f"Total: {to_text(sum(times))}"]
