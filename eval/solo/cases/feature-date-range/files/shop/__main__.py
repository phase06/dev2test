import argparse

from . import report, weekly_email


def main():
    parser = argparse.ArgumentParser(prog="shop")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("report", help="sales per product")
    commands.add_parser("email", help="text of the weekly email")
    args = parser.parse_args()
    if args.command == "report":
        print(report.build())
    else:
        print(weekly_email.build())


if __name__ == "__main__":
    main()
