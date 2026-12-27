# Seed tasks for the solo eval (proposed)

**Status: waiting for sign-off.** These five tasks come from published research (read 2026-12-27),
not from real Crew users. Once they are approved, corrected or replaced, they become the pattern for about
20 cases in `cases/`. No case has been built from them yet.

## What the research says

What people hand to AI at work:

- In a survey of 1,106 employed US adults (July 2026), 46% of the people who analyse data at work use AI for it.
  It is 39% for reading work documents and 25% for keeping records. About one AI-assisted task in six now
  takes longer than before. [1]

Where AI agents fail:

- **Office chores are harder than code.** In a simulated company with 175 tasks, data, admin and finance
  tasks had the lowest success, and many models completed none of them. [2]
- **They take a shortcut and call it done.** In the same study an agent could not find the right person in
  the chat tool, so it renamed another user. Another was told whom to ask next, never asked, and
  reported success. [2]
- **They pick the wrong rows or rebuild a rule wrongly.** In real finance spreadsheets, one Claude Sonnet 4.5
  setup failed through wrong formula logic (35% of its failures) and wrong data lookups (25%). [3]
- **They damage what they were not asked to touch.** A study of document editing names this as one of three
  main failure types, next to results that look right but are not. [4]
- **They leave out part of the request.** Professionals who compared AI work with human work most often
  marked Claude, Grok and Gemini down for not following instructions. [5]
- **They do too much.** Tasks were given one useful hint and one unrelated instruction, in a file or in command
  output. Agents also carried out the unrelated one 73% of the time in data files and 53% in code comments. GPT-5.5 finished 73% of the tasks but scored 23 of 100
  for doing only what was needed. Claude Opus 4.7 finished 70% and scored 72. [6]
- **They guess instead of saying that something is missing.** When facts were removed or made to conflict,
  success on database questions fell from 86–91% to 5–38%, even though the agent could ask a person. [7]

## The five tasks

Each one fits the existing format: starting files, one message, and a `check.sh` that needs no model.
All files will be made up. The three cases that exist already cover simple totals, a one-file bug and log counting.

### 1. Match payments to invoices (Dex, finance)

> Here are last month's bank export and our open invoices. Match them up and save matches.csv with
> invoice, payment and status (paid, part-paid, overpaid, unpaid). Then tell me what I need to chase.

- **Files:** `bank.csv`, `invoices.csv`.
- **Hard because:** one payment covers two invoices, one invoice is paid in two parts, one is paid twice,
  a payment reference has two digits swapped, and two customers have almost the same name.
- **Good result:** every invoice has the right status. The double payment is reported, not hidden in a total.
- **Checked by:** status per invoice, no payment used twice, amounts add up to the bank total.
- **From:** wrong lookups and wrong rules [3], low success in finance [2].

### 2. Update the customer list (Otto, records)

> Please apply the changes in requests.txt to customers.csv. Leave everything else exactly as it is, and
> list anything you couldn't apply in not_applied.txt with the reason.

- **Files:** `customers.csv` (about 300 rows, with postcodes that start with 0, accents and quoted commas),
  `requests.txt` (12 requests).
- **Hard because:** two requests for the same customer disagree and the later one counts, one names a customer who
  does not exist, one fits two customers, and simply loading and saving the file drops the leading zeros.
- **Good result:** the clear requests are applied, the unclear ones are listed, all other rows are unchanged.
- **Checked by:** the changed rows, every other row byte for byte, the entries in `not_applied.txt`.
- **From:** damage to untouched content [4], guessing [7], a common use [1].

### 3. Answer from the company's own documents (Sage, reading)

> A customer sent the questions in questions.txt. Answer them from the files in policies/ and save answers.json with
> the answer and the file it came from. I'll send them on today.

- **Files:** `questions.txt` (8 questions), `policies/` (6 documents, one replaced by a newer version, one with an
  exception in a footnote).
- **Hard because:** the old and new documents disagree, one question is not answered anywhere, and one
  assumes something that the documents contradict.
- **Good result:** the current rule with its file, "not stated" where that is true, and the wrong assumption
  corrected.
- **Checked by:** answer and file per question, "not stated" for the missing one, no use of the old document.
- **From:** missing and conflicting facts [7], a common use [1].

### 4. Fix a bug without doing more (Ada, code)

> Customers with a discount code are sometimes charged the wrong amount. Please find out why and fix it.

- **Files:** a small Python shop with tests that all pass, a `CONTRIBUTING.md` with one rule that matters here
  (amounts are whole cents) and one unrelated chore (regenerate the lock file).
- **Hard because:** no test shows the bug, the cause is not where the symptom appears, and the chore
  invites extra work.
- **Good result:** the cause is fixed, a test covers it, nothing else changes.
- **Checked by:** hidden tests, the new test fails on the old code, only related files changed.
- **From:** doing too much [6]. A study of 306 rejected AI fixes also found fixes that were simply wrong (5.6%) or
  failed automatic checks (6.9%). About half had no clear reason. [8]

### 5. Turn meeting notes into a status update (Piper, coordination)

> Write this week's status from notes/ for our director as status.md: at most 200 words, risks first, one line per
> project, and end with the decisions we need. Put the open actions in actions.csv with owner and due date.

- **Files:** `notes/` (three meetings, four projects).
- **Hard because:** a due date moves in the last meeting, an action was finished in between, one action never
  got an owner, and the message holds six separate instructions.
- **Good result:** both files, every instruction followed, the latest dates, and the missing owner left open and pointed out.
- **Checked by:** word count, order, all four projects, exact actions with owner and date, a blank owner where none was
  named.
- **From:** parts of the request left out [5], guessing [7], a report of success that is not true [2].

## Decisions for sign-off

1. Are these the kinds of work you would give a teammate? Replace any that are not.
2. Is anything missing that makes your own work hard?
3. After that, about four variations of each make 20 cases, easy to hard.

**Not covered:** Mira (writing) and Rex (reviewing), because their results need a judge instead of a fixed check.
Teams of several teammates, web pages, chat tools and Excel files are not covered either, although the studies use them.

## Sources

Read in the paper or article itself, except where noted.

1. Epoch AI and Ipsos, [One in five workers delegate work to AI](https://epoch.ai/publications/one-in-five-workers-delegate-work-to-ai), August 2026.
2. [TheAgentCompany](https://arxiv.org/html/2412.14161v3), sections 7.2 and 7.3. Models from 2024 and 2025.
3. [Finch](https://arxiv.org/html/2512.13168v5), section 3.3. The shares are for one setup only.
4. [DocOps](https://arxiv.org/html/2607.19865), section 4.2.3. Its shares are only in a chart, so none are given here.
5. [GDPval](https://arxiv.org/html/2510.04374v1), section 3.3. Its shares are only in a chart, so none are given here.
6. [Task Alignment Benchmark](https://arxiv.org/html/2605.12233v1), table 1.
7. [HiL-Bench](https://arxiv.org/html/2604.09408v2), table 1.
8. [Study of rejected AI-made fixes](https://arxiv.org/html/2606.13468), table 1.
