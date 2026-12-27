import unittest

from bankfiles import alpina, coast, nordbank


class ImporterTest(unittest.TestCase):
    def test_alpina(self):
        rows = alpina.load(["Date;Text;Amount", "01.09.2026;Rent  September;-1250.00"])
        self.assertEqual(rows, [{"date": "2026-09-01", "cents": -125000, "text": "Rent September"}])

    def test_coast(self):
        rows = coast.load(["booked,amount,description", "02.09.2026,(42.10),Water works"])
        self.assertEqual(rows, [{"date": "2026-09-02", "cents": -4210, "text": "Water works"}])

    def test_nordbank(self):
        rows = nordbank.load(["Text;Datum;Betrag", "Miete;01.09.2026;-50"])
        self.assertEqual(rows, [{"date": "2026-09-01", "cents": -5000, "text": "Miete"}])


if __name__ == "__main__":
    unittest.main()
