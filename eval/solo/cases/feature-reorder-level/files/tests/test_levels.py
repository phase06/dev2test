import unittest

from stock import levels


class LowTest(unittest.TestCase):
    def test_ten_or_fewer(self):
        products = [{"sku": "A", "quantity": 11}, {"sku": "B", "quantity": 10}, {"sku": "C", "quantity": 0}]
        self.assertEqual([p["sku"] for p in levels.low(products)], ["B", "C"])


if __name__ == "__main__":
    unittest.main()
