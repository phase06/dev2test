"""Hours per client."""
from .times import to_minutes, to_text


def quarters(minutes):
    """Clients pay per started quarter of an hour, see the contracts."""
    return -(-minutes // 15) * 15


def build(entries):
    clients = {}
    for day, client, time in entries:
        clients[client] = clients.get(client, 0) + quarters(to_minutes(time))
    return [f"{client}: {to_text(minutes)}" for client, minutes in sorted(clients.items())]
