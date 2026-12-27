import unittest
from datetime import date

from library.loans import can_renew, due


class LoanTest(unittest.TestCase):
    def test_book_period(self):
        self.assertEqual(due("book", date(2026, 9, 1)), date(2026, 9, 29))

    def test_film_period(self):
        self.assertEqual(due("film", date(2026, 9, 1)), date(2026, 9, 8))

    def test_renewed_film(self):
        self.assertEqual(due("film", date(2026, 9, 1), renewals=2), date(2026, 9, 22))

    def test_renew_twice(self):
        self.assertTrue(can_renew(1))
        self.assertFalse(can_renew(2))

    def test_reserved(self):
        self.assertFalse(can_renew(0, reserved=True))
