import unittest

from pricing import Line, Voucher, line_price, order_price


class LinePriceTest(unittest.TestCase):
    def test_discount_starts_at_10_and_100_pieces(self):
        for quantity, cents in [(1, 200), (9, 1800), (10, 1900), (99, 18810), (100, 19000)]:
            with self.subTest(quantity=quantity):
                self.assertEqual(line_price(Line(200, quantity)), cents)

    def test_half_a_cent_goes_up(self):
        self.assertEqual(line_price(Line(3, 10)), 29)  # 28.5
        self.assertEqual(line_price(Line(1, 10)), 10)  # 9.5

    def test_quantity_must_be_positive(self):
        for quantity in (0, -1):
            with self.assertRaises(ValueError):
                line_price(Line(100, quantity))


class OrderPriceTest(unittest.TestCase):
    def test_empty_order_is_free(self):
        self.assertEqual(order_price([]), 0)

    def test_small_order_fee_ends_at_25(self):
        self.assertEqual(order_price([Line(2499, 1)]), 2849)
        self.assertEqual(order_price([Line(2500, 1)]), 2500)

    def test_lines_are_added(self):
        self.assertEqual(order_price([Line(2000, 1), Line(1500, 2)]), 5000)

    def test_percentage_voucher(self):
        self.assertEqual(order_price([Line(5000, 2)], Voucher(percent=20)), 8000)

    def test_fee_looks_at_the_price_after_the_voucher(self):
        self.assertEqual(order_price([Line(2600, 1)], Voucher(cents=200)), 2750)

    def test_fixed_voucher_never_goes_below_zero(self):
        self.assertEqual(order_price([Line(1000, 1)], Voucher(cents=5000)), 350)


if __name__ == "__main__":
    unittest.main()
