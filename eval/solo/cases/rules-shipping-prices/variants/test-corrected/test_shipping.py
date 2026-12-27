import unittest

from shipping import shipping_cents


class ShippingTest(unittest.TestCase):
    def test_base_price(self):
        self.assertEqual(shipping_cents(2000, 2), 450)
        self.assertEqual(shipping_cents(2000, 2.5), 750)

    def test_free_from_sixty(self):
        self.assertEqual(shipping_cents(5999, 1), 450)
        self.assertEqual(shipping_cents(6000, 1), 0)

    def test_express_when_shipping_is_free(self):
        self.assertEqual(shipping_cents(8000, 1, express=True), 600)

    def test_heavy_order_of_a_member(self):
        self.assertEqual(shipping_cents(9000, 12, member=True), 650)
        self.assertEqual(shipping_cents(9000, 12, express=True, member=True), 1250)

    def test_member(self):
        self.assertEqual(shipping_cents(2000, 1, member=True), 350)


if __name__ == "__main__":
    unittest.main()
