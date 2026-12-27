"""python3 -m hours VIEW FILE"""
import importlib
import sys


def main(view, path):
    with open(path, encoding="utf-8") as f:
        entries = [line.split() for line in f if line.strip()]
    try:
        print("\n".join(importlib.import_module(f"hours.{view}").build(entries)))
    except ValueError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main(*sys.argv[1:])
