import unittest

from pricing import Line, Voucher, line_price, order_price


class PricingTest(unittest.TestCase):
    def test_line(self):
        self.assertEqual(line_price(Line(200, 5)), 1000)

    def test_discount(self):
        self.assertEqual(line_price(Line(200, 50)), 9500)
        self.assertEqual(line_price(Line(200, 200)), 35200)

    def test_order(self):
        self.assertEqual(order_price([Line(5000, 1)]), 5000)

    def test_voucher(self):
        self.assertEqual(order_price([Line(10000, 1)], Voucher(percent=10)), 9000)
