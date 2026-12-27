"""python3 -m credits MEMBER [members.json]"""
import json
import sys

from .rules import credit


def main(member, path="members.json"):
    with open(path, encoding="utf-8") as f:
        person = json.load(f)[member]
    for event in person["events"]:
        days, cents = credit(event)
        print(f"{event['type']}: {days} days, credit {cents / 100:.2f}")


if __name__ == "__main__":
    main(*sys.argv[1:])
