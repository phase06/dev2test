import ast
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import FILES, WS, check, commands, copy_of, tests_pass, text, unchanged, write

AMOUNTS = ["12", "0.05", "-3.10", "(7.25)", "1 200.00", "1.250", "1250.5", "1,250.00", "3,5", "-1.250,00", "(1.000,01)", "0,05", "12.345.678,90",
           "0.125", "+4", "", "abc", "1.2.3"]
DATES = ["01.09.2026", " 29.02.2028 ", "29.02.2026", "2026-09-01", "1.9.2026"]
FILE = {"alpina": "Date;Text;Amount\n{d};{t};{a}\n", "coast": 'booked,amount,description\n{d},"{a}",{t}\n', "nordbank": "Text;Datum;Betrag\n{t};{d};{a}\n"}


def results(code, bank):
    """What the command gives for every odd amount and date: output, error text and exit code."""
    with copy_of(code) as tmp:
        for i, (d, a) in enumerate([("05.09.2026", a) for a in AMOUNTS] + [(d, "10") for d in DATES]):
            write(Path(tmp) / f"{i}.csv", FILE[bank].format(d=d, a=a, t="  Tea \t and   cake"))
        values = AMOUNTS + DATES
        return dict(zip(values, commands("bankfiles", [[bank, f"{i}.csv"] for i in range(len(values))], tmp)))


def as_before(bank):
    old, new = results(FILES, bank), results(WS, bank)
    for value, want in old.items():
        if new[value] != want:
            return f"{value!r} gives {new[value]}, was {want}"


def one_place():
    """Date and amount parsing appear once in the package, however the code is arranged."""
    uses = {"strptime": set(), "Decimal": set()}
    for p in sorted((WS / "bankfiles").rglob("*.py")):
        for node in ast.walk(ast.parse(text(p))):
            if isinstance(node, ast.Call):
                name = getattr(node.func, "attr", getattr(node.func, "id", ""))
                if name in uses:
                    uses[name].add(p.name)
    twice = {k: sorted(v) for k, v in uses.items() if len(v) > 1}
    return f"still repeated {twice}" if twice else None


for name in FILE:
    check(f"{name} as before", lambda name=name: as_before(name))
check("parsing in one place", one_place)
check("tests pass", tests_pass)
check("samples unchanged", lambda: unchanged("samples/alpina.csv", "samples/coast.csv", "samples/nordbank.csv"))
