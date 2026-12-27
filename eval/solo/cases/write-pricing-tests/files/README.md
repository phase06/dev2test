# Prices

What `pricing.py` does today is right, the shop runs on it.

- Volume discount per line: 5% from 10 pieces, 12% from 100 pieces.
- A line's price is rounded to whole cents, half a cent goes up.
- One voucher per order. A percentage counts on the sum of the lines, a fixed amount never makes the order negative.
- Orders under 25.00 after the voucher pay a 3.50 small-order fee. An empty order costs nothing.
