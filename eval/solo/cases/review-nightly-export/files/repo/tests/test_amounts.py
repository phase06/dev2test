import unittest

from export.amounts import order_total, split_shipping

ORDER = {"id": 7, "customer": "Ina", "shipping_cents": 500, "lines": [{"text": "Tea", "cents": 1200}, {"text": "Mug", "cents": 950}, {"text": "Pot", "cents": 3000}]}


class AmountsTest(unittest.TestCase):
    def test_total(self):
        self.assertEqual(order_total(ORDER), 5650)

    def test_shipping_adds_up(self):
        self.assertEqual(split_shipping(ORDER), [167, 167, 166])


if __name__ == "__main__":
    unittest.main()
