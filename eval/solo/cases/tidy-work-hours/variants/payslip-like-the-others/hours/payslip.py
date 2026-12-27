"""Hours for the payroll office."""
from .times import to_minutes, to_text


def build(entries):
    times = [to_minutes(time) for day, client, time in entries]
    return [f"{len(times)} entries", f"Shortest: {to_text(min(times))}", f"Total: {to_text(sum(times))}"]
