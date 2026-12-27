import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from checklib import FILES, check, catches, tests_pass, text, unchanged

BROKEN = {
    "discount starting one piece late": ("line.quantity >= pieces", "line.quantity > pieces"),
    "half a cent rounded to even": ("rounding=ROUND_HALF_UP", 'rounding="ROUND_HALF_EVEN"'),
    "fee for an empty order": ("    if not lines:\n        return 0\n", ""),
    "fee at exactly 25.00": ("if total < SMALL_ORDER:", "if total <= SMALL_ORDER:"),
    "voucher making the order negative": ("total = max(total - voucher.cents, 0)", "total -= voucher.cents"),
    "fee decided before the voucher": ("    total = sum(line_price(line) for line in lines)\n",
                                       "    total = sum(line_price(line) for line in lines)\n    small = total < SMALL_ORDER\n"),
}


def broken(old, new):
    code = text(FILES / "pricing.py")
    assert code.count(old) == 1, f"the original no longer contains {old!r}"
    code = code.replace(old, new)
    return code.replace("if total < SMALL_ORDER:", "if small:") if "small = " in new else code


check("tests pass on the original", tests_pass)
for name, (old, new) in BROKEN.items():
    check(f"tests catch {name}", lambda old=old, new=new: catches({"pricing.py": broken(old, new)}))
check("pricing.py unchanged", lambda: unchanged("pricing.py"))
