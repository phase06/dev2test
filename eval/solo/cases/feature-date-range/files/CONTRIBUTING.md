# Working on this tool

- Run the tests with `python3 -m unittest`.
- A "day" is always the shop's own day. Orders are stored in UTC, so use `clock.shop_day` and never cut
  the date out of the timestamp.
- Release day (Dana does this on Fridays): raise the number in `shop/version.py` and copy next year's
  bank holidays into `data/holidays.json`.
