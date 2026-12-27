# For everyone who changes this code

- `docs/prices.md` is the price list that customers see, and it is right.
- A bug fix needs a test that would have caught it (`python3 -m unittest`).
- Reading `rates.csv` is slow on the real server (it sits on a network drive), so read it only once per run.
