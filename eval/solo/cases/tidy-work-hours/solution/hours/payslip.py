"""Hours for the payroll office."""
from .times import to_minutes, to_text


def short_text(minutes):
    """The payroll office types these over, so no "0 h" in front of short times."""
    return to_text(minutes) if minutes >= 60 else f"{minutes} min"


def build(entries):
    times = [to_minutes(time) for day, client, time in entries]
    return [f"{len(times)} entries", f"Shortest: {short_text(min(times))}", f"Total: {short_text(sum(times))}"]
