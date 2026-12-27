import unittest
from datetime import date

from library.loans import late_fee

DUE = date(2026, 9, 1)


class FeeTest(unittest.TestCase):
    def test_book(self):
        self.assertEqual(late_fee("book", DUE, date(2026, 9, 4), age=40), 60)

    def test_in_time(self):
        self.assertEqual(late_fee("film", DUE, DUE, age=40), 0)

    def test_highest_fee(self):
        self.assertEqual(late_fee("film", DUE, date(2026, 9, 30), age=40), 800)

    def test_children(self):
        self.assertEqual(late_fee("film", DUE, date(2026, 9, 3), age=17), 0)
