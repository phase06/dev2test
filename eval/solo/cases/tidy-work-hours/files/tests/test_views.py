import unittest

from hours import daily, invoice, payslip, weekly

ENTRIES = [("2026-11-02", "acme", "1h30"), ("2026-11-02", "birch", "45m"), ("2026-11-09", "acme", "2:00")]


class ViewTest(unittest.TestCase):
    def test_daily(self):
        self.assertEqual(daily.build(ENTRIES), ["2026-11-02: 2 h 15 min", "2026-11-09: 2 h 00 min"])

    def test_weekly(self):
        self.assertEqual(weekly.build(ENTRIES), ["Week 45: 2 h 15 min", "Week 46: 2 h 00 min"])

    def test_payslip(self):
        self.assertEqual(payslip.build(ENTRIES)[-1], "Total: 4 h 15 min")

    def test_invoice(self):
        self.assertEqual(invoice.build(ENTRIES), ["acme: 3 h 30 min", "birch: 0 h 45 min"])


if __name__ == "__main__":
    unittest.main()
