"""python3 -m export DAY FILE"""
import sys

from . import csv_file, customer_mail, store
from .service import connect


def main(day, path):
    service = connect()
    orders = store.all_orders(service, day)
    csv_file.write(orders, path)
    for order in orders:
        service.send_mail(order["customer"], customer_mail.text(order))


if __name__ == "__main__":
    main(*sys.argv[1:])
