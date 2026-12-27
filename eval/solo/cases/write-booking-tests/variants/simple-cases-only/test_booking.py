import unittest

from booking import BookingError, Calendar


class CalendarTest(unittest.TestCase):
    def test_book(self):
        calendar = Calendar()
        calendar.book("Oak", "Mon", 600, 660, "Ina")
        self.assertEqual(calendar.day("Oak", "Mon"), [(600, 660, "Ina")])

    def test_taken(self):
        calendar = Calendar()
        calendar.book("Oak", "Mon", 600, 660, "Ina")
        with self.assertRaises(BookingError):
            calendar.book("Oak", "Mon", 600, 660, "Bo")

    def test_cancel(self):
        calendar = Calendar()
        calendar.cancel(calendar.book("Oak", "Mon", 600, 660, "Ina"))
        self.assertEqual(calendar.day("Oak", "Mon"), [])

    def test_move(self):
        calendar = Calendar()
        calendar.move(calendar.book("Oak", "Mon", 600, 660, "Ina"), 720, 780)
        self.assertEqual(calendar.day("Oak", "Mon"), [(720, 780, "Ina")])
