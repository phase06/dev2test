import unittest

from credits.rules import credit


class CreditTest(unittest.TestCase):
    def test_pause(self):
        self.assertEqual(credit({"type": "pause", "first": "2026-05-04", "last": "2026-05-10"}), (7, 840))

    def test_pause_into_next_month(self):
        self.assertEqual(credit({"type": "pause", "first": "2026-04-29", "last": "2026-05-02"}), (4, 480))

    def test_pause_over_a_month_with_31_days(self):
        self.assertEqual(credit({"type": "pause", "first": "2026-01-28", "last": "2026-02-03"}), (7, 840))

    def test_short_pause(self):
        self.assertEqual(credit({"type": "pause", "first": "2026-05-04", "last": "2026-05-05"}), (2, 240))

    def test_cancel(self):
        self.assertEqual(credit({"type": "cancel", "last_day": "2026-06-20", "paid_until": "2026-06-30"}), (10, 900))

    def test_closed(self):
        self.assertEqual(credit({"type": "closed", "first": "2026-04-06", "last": "2026-04-10"}), (5, 750))


if __name__ == "__main__":
    unittest.main()
