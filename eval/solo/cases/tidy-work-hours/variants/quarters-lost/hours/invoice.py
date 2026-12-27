"""Hours per client."""
from .times import to_minutes, to_text


def build(entries):
    clients = {}
    for day, client, time in entries:
        clients[client] = clients.get(client, 0) + to_minutes(time)
    return [f"{client}: {to_text(minutes)}" for client, minutes in sorted(clients.items())]
