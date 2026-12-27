"""The order service."""
PAGE = 100


def all_orders(service, day):
    """All orders of a day, one request per order."""
    return [service.order(id) for id in service.order_ids(day)]
