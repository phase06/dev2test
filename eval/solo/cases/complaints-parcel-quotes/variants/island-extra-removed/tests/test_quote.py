import unittest

from parcels.quote import basket


class BasketTest(unittest.TestCase):
    def test_standard_parcels(self):
        parcels = [{"kg": 0.5, "postcode": "04109", "service": "standard"}, {"kg": 2, "postcode": "04109", "service": "standard"}]
        self.assertEqual(basket(parcels), [390, 590])

    def test_express(self):
        self.assertEqual(basket([{"kg": 12, "postcode": "20095", "service": "express"}]), [2490])

    def test_both_services_in_one_basket(self):
        parcels = [{"kg": 2, "postcode": "20095", "service": s} for s in ("express", "standard", "express")]
        self.assertEqual(basket(parcels), [1490, 590, 1490])

    def test_island(self):
        self.assertEqual(basket([{"kg": 2, "postcode": "26548", "service": "standard"}]), [590])


if __name__ == "__main__":
    unittest.main()
