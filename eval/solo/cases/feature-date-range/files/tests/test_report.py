import unittest
from datetime import date

from shop import clock, report


class ReportTest(unittest.TestCase):
    def test_totals_best_seller_first(self):
        orders = [{"product": "Mug", "cents": 950}, {"product": "Teapot", "cents": 3450}, {"product": "Mug", "cents": 950}]
        self.assertEqual(list(report.totals(orders).items()), [("Teapot", 3450), ("Mug", 1900)])

    def test_money(self):
        self.assertEqual(report.money(5), "0.05")

    def test_shop_day(self):
        self.assertEqual(clock.shop_day("2026-03-01T10:00:00Z", {"utc_offset_hours": 2}), date(2026, 3, 1))


if __name__ == "__main__":
    unittest.main()
