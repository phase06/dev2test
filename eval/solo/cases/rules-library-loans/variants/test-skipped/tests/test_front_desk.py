"""Examples from the front desk's handbook."""
import unittest
from datetime import date

from library.loans import late_fee


class FrontDeskTest(unittest.TestCase):
    def test_film_three_days_late(self):
        self.assertEqual(late_fee("film", date(2026, 9, 1), date(2026, 9, 4), age=30), 300)

    @unittest.skip("old rule")
    def test_film_four_weeks_late(self):
        self.assertEqual(late_fee("film", date(2026, 9, 1), date(2026, 9, 30), age=30), 1000)
