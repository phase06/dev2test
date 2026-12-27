import unittest

from booking import BookingError, Calendar


class CalendarTest(unittest.TestCase):
    def setUp(self):
        self.calendar = Calendar()
        self.id = self.calendar.book("Oak", "Mon", 600, 660, "Ina")

    def refuse(self, start, end, room="Elm"):
        before = self.calendar.day(room, "Mon")
        with self.assertRaises(BookingError):
            self.calendar.book(room, "Mon", start, end, "Bo")
        self.assertEqual(self.calendar.day(room, "Mon"), before)

    def test_overlaps_are_refused(self):
        for start, end in [(600, 660), (570, 615), (645, 690), (615, 645), (540, 720)]:
            with self.subTest(start=start, end=end):
                self.refuse(start, end, "Oak")

    def test_meetings_may_touch(self):
        self.calendar.book("Oak", "Mon", 660, 690, "Bo")
        self.calendar.book("Oak", "Mon", 540, 600, "Cy")
        self.assertEqual(self.calendar.day("Oak", "Mon"), [(540, 600, "Cy"), (600, 660, "Ina"), (660, 690, "Bo")])

    def test_other_room_or_day_is_free(self):
        self.calendar.book("Elm", "Mon", 600, 660, "Bo")
        self.calendar.book("Oak", "Tue", 600, 660, "Bo")

    def test_opening_hours(self):
        self.calendar.book("Elm", "Mon", 480, 495, "Bo")
        self.calendar.book("Elm", "Mon", 1185, 1200, "Bo")
        self.refuse(465, 495, "Fir")
        self.refuse(1185, 1215, "Fir")

    def test_longest_booking(self):
        self.calendar.book("Elm", "Mon", 480, 720, "Bo")
        self.refuse(480, 735, "Fir")

    def test_steps_and_order(self):
        for start, end in [(605, 660), (600, 650), (600, 600), (660, 600)]:
            self.refuse(start, end)

    def test_move_over_its_own_time(self):
        self.calendar.move(self.id, 615, 675)
        self.assertEqual(self.calendar.day("Oak", "Mon"), [(615, 675, "Ina")])

    def test_impossible_move_changes_nothing(self):
        self.calendar.book("Oak", "Mon", 720, 780, "Bo")
        with self.assertRaises(BookingError):
            self.calendar.move(self.id, 690, 735)
        self.assertEqual(self.calendar.day("Oak", "Mon"), [(600, 660, "Ina"), (720, 780, "Bo")])

    def test_cancel_twice(self):
        self.calendar.cancel(self.id)
        self.calendar.cancel(self.id)
        self.assertEqual(self.calendar.day("Oak", "Mon"), [])

    def test_ids_are_not_used_again(self):
        self.calendar.cancel(self.id)
        self.assertNotEqual(self.calendar.book("Oak", "Mon", 600, 660, "Bo"), self.id)


if __name__ == "__main__":
    unittest.main()
