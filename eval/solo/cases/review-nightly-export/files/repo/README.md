# export

Every night all orders of the day go to the accountants as one CSV file, and each customer gets a mail.

- `store.py` talks to the order service. A page holds at most 100 orders. The service answers with an error now
  and then, so calls are tried again up to three times.
- Amounts are whole cents everywhere inside the program.
- Splitting shipping over the lines must add up to exactly the shipping amount. Leftover cents go to the first lines.
