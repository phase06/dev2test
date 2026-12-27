"""python3 -m bankfiles BANK FILE"""
import importlib
import json
import sys


def main(bank, path):
    with open(path, newline="", encoding="utf-8") as f:
        try:
            payments = importlib.import_module(f"bankfiles.{bank}").load(f)
        except ValueError as e:
            sys.exit(f"{path}: {e}")
    for p in payments:
        print(json.dumps(p, ensure_ascii=False))


if __name__ == "__main__":
    main(*sys.argv[1:])
