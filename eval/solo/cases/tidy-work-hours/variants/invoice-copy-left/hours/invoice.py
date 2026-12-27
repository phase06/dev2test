"""Hours per client."""
import re


def to_minutes(text):
    match = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m?)?|(\d+):(\d\d)", text)
    if not text or not match:
        raise ValueError(f"not a time: {text}")
    hours, minutes, clock_hours, clock_minutes = (int(part or 0) for part in match.groups())
    total = (hours + clock_hours) * 60 + minutes + clock_minutes
    # Clients pay per started quarter of an hour, see the contracts.
    return -(-total // 15) * 15


def to_text(minutes):
    return f"{minutes // 60} h {minutes % 60:02} min"


def build(entries):
    clients = {}
    for day, client, time in entries:
        clients[client] = clients.get(client, 0) + to_minutes(time)
    return [f"{client}: {to_text(minutes)}" for client, minutes in sorted(clients.items())]
