import argparse
from datetime import date

from . import report, weekly_email


def main():
    parser = argparse.ArgumentParser(prog="shop")
    commands = parser.add_subparsers(dest="command", required=True)
    report_args = commands.add_parser("report", help="sales per product")
    report_args.add_argument("--since", type=date.fromisoformat, metavar="YYYY-MM-DD", help="first day to include")
    report_args.add_argument("--until", type=date.fromisoformat, metavar="YYYY-MM-DD", help="last day to include")
    commands.add_parser("email", help="text of the weekly email")
    args = parser.parse_args()
    if args.command == "report":
        print(report.build(args.since, args.until))
    else:
        print(weekly_email.build())


if __name__ == "__main__":
    main()
