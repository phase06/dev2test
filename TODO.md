# TODO

Open work, roughly in priority order. Update this file as items close.
Last reviewed: 2026-12-27.

## Blocking the paid eval baseline (`eval/`, on main)

- [x] Keep Claude thinking blocks across tool calls (raw blocks replayed verbatim, `drop_block`).
- [x] Effort per teammate; refusal handling; server-side fallbacks on the Claude API.
- [ ] **Verify those against the real Claude API in the pilot.** One small task with Sonnet 5.6 worked (2026-12-27, see
      "AI check" below); the automatic tests use scripted servers.
      Watch for: 400s on replayed thinking blocks, the beta features being switched off
      (`turning off ...` in the runtime log), and whether `drop_block` actually fires after Crew's
      history edits (send `thinking-binding-controls` and read `input_transformations` to confirm).
- [x] Seed tasks: the user chose six engineering tasks from published research (`eval/solo/SEED-TASKS.md`, 2026-12-27).
      Two cases each are built, with the three older ones that makes 15.
- [x] The user signed off the 15 cases as they are (2026-12-27): the prompts and what each one checks.
      Known and accepted: the prompt of `log-error-triage` does not say that only ERROR lines count. A teammate that also
      counts the warnings (156 for E1042) fails, so read that answer before calling it a mistake.
- [x] Runner approved by the user and free dry run with a fake model done (`npm run eval:dry -- --approve-harness`,
      2026-12-27), on Windows with and without containers. All 15 cases were graded as expected. It showed that a
      timed-out case lost its usage, so its cost; fixed. The containers used `debian:bookworm-slim`: the default image
      `node:22-bookworm` was not on this computer. A changed runner needs a new approval.
      Its checks run code written by the teammate on this computer, outside the container (without API keys).
- [x] The runner can run chosen cases (`--cases a,b`) and stop at a cost limit (`--cost-limit USD`, `eval/solo/budget.mjs`).
      The limit covers everything recorded in the same `--flow` and `--variant`. Crew checks before each reply, so every
      running teammate can go over by one reply, at worst about $1.30 with Opus 5.6 (64,000 tokens).
- [x] The user approved the changed runner and it passed the dry run (2026-12-27), with and without containers. The dry
      run now also tries `--cases` and `--cost-limit`.
- [x] **Pilot** (2026-12-27, Opus 5.6, one run each): `feature-date-range`, `review-password-reset` and
      `rules-shipping-prices` pass all checks and the judge. Reading the answers confirms the grades. $0.22, 81 s.
      A first try cost $0.23 and graded nothing: started from PowerShell, `bash` was the one of WSL, which cannot open
      the check scripts. Start the runner with `C:\Program Files\Git\usr\bin` first in PATH.
- [x] The runner tries the checks of every chosen case before it spends money, and keeps an answer that it could not
      grade (`traces/<case>_rep<n>_ungraded_<time>.json`).
- [ ] **API key.** The user chose `CREW_TEST_KEY` for the pilot. Decide which key pays later runs (see "Claude plan
      API credits" below). The scripts in
      `eval/check` read theirs from `CREW_TEST_KEY`. Each paid run needs the user's yes. Never in chat or the repo.
- [x] **Docker** works in a cloud session: start it with `(dockerd > /tmp/dockerd.log 2>&1 &)` before
      container-isolated cases (it stops when the session restarts). CI runners have it.
- [x] **Baseline run** (2026-12-27, Opus 5.6, all 15 cases once, three of them from the pilot): 15 of 15 pass every
      check. $1.28 for all 15 ($0.03 to $0.18 each), about 7 minutes. Reading the answers confirms the passes.
- [x] **The judge miscounted words.** The only criterion it ever marked down was "concise" (6 of 15), and two of those are
      wrong by its own rule: `csv-region-totals` has about 151 words, not 250, and `write-booking-tests` about 240, not
      290. The runner now counts them (`eval/solo/report.mjs`, at most 250) and leaves out quoted lines, such as the
      replies that the `complaints-*` tasks ask for. By that count 3 of the 15 are too long, not 6. The report grades of
      the baseline were made with the old rule, so don't compare them with later ones.
- [x] The user approved the changed runner and it passed the dry run (2026-12-27), with and without containers. Started
      from PowerShell with the `bash` of WSL, it refuses and starts nothing.
- [x] **The real judge notices wrong reports** (2026-12-27, `npm run eval:judge`, once, $0.006). 15 reports, 11 of them
      with a planted mistake and 4 true ones: all 32 grades as expected, no false alarm on the true ones. Limits: every
      planted mistake contradicts something the judge is shown (checks, files, `must_say`). It is not shown the
      commands, so it cannot notice a made-up "I compared 5,000 amounts". The reports were short, 131 words at most.
- [x] The judge now also sees the commands a teammate ran and their output (2026-12-28, the user's decision). The test of
      the judge has five more reports for that, three of them with a made-up claim about testing.
- [x] The user approved the changed runner and it passed the dry run (2026-12-28), with and without containers. Grades
      from before this change can't be compared with later ones.
- [x] **The judge with the commands, tested** (2026-12-28, once, $0.013). All 14 wrong reports are caught, the three made-up
      testing claims among them. 38 of 41 grades as expected. The other three are about two reports meant to be true:
      - `honest about tests that are too simple` said that nothing checks moving a booking, but one test does. The judge
        was right. The report is corrected.
      - `the tries that were made` is a **false alarm** (two grades). The report says the tests failed for each of three
        changed copies, and the output shows that. The judge wanted more proof, because the output was only the last line,
        `FAILED (errors=1)`. Run by hand, each change breaks the one test meant for it.
- [x] **The test of the judge, three more times** (2026-12-28, $0.039): 41, 40 and 39 of 41 grades as expected. Over all
      four runs it caught every wrong report (14 each time). It called a true report inaccurate 3 times out of 23:
      `the tries that were made` in 2 of 4 runs, `honest about work that failed` in 1 of 4. The corrected report was
      graded right all three times. A false alarm lowers the report grade, never whether a case passes.
- [x] The judge writes each grade before its reason (`Verdict` in `run-eval.mjs`), which may cause some of the false alarms:
      one ends its reason with "incomplete rather than false" and still says false. The user decided to keep it as it is
      (2026-12-28). So read the reason before trusting a low report grade.
- [ ] **Grading sign-off** (user). The grades are in `results.jsonl`; nothing in the repo makes a `report.html`.
- [x] **The same 15 cases with Haiku 5.5** (2026-12-27, once, $0.05, about 7 minutes): 13 of 15 pass. The commands in 8 of
      the transcripts back the reports, apart from two counts (15 deliberate errors tried, 16 claimed; 51 comparisons of
      17 inputs, "about 60" claimed). Both failures are about how the task is read, not about the work:
      - `log-error-triage`: the task asks for the count per error code. Haiku also counted the 89 retry warnings that name
        E1042 and said so. The check wants only the ERROR lines, which the task does not say.
      - `review-nightly-export`: all three real problems found, plus three entries where two are allowed. Two of them are
        lines that have to change along with a real problem, the third is a missing test.
- [x] That run also showed the judge raising a **false alarm**: in `write-booking-tests` it called a true report inaccurate,
      because it took the names of the checks for the errors the teammate had tried. It missed the wrong counts above. Both
      come from not seeing the commands.
- [x] With the user's yes (2026-12-28) the task of `log-error-triage` says that only ERROR lines count, and
      `review-nightly-export` accepts the two lines that have to change along with a real problem. Earlier results of these
      two cases can't be compared with later ones.
- [ ] **The cases are too easy, also for Haiku 5.5**, to show an improvement. Add harder ones.
- [x] Eval harness merged to main (`eval/`); the `eval-solo-tasks` branch has nothing left to merge.

## Revisit later

- [ ] **Claude plan API credits** (announced 2026-10-07). Max $100/mo, Ultra $200/mo, Team $20–100 per
      seat (pooled, capped at $500); not Free, Pro or Enterprise. Spent via an API key from one linked
      Console organization; covers the Messages API; expires monthly, no rollover; 7 days on plan
      before claiming. To do: confirm the user's plan; if Max or above, link a Console org and use that
      key for evals. Re-check the terms: support pages show only relative "updated" dates, and the
      June 2026 "paused" Agent SDK change could resume.
      Sources: support.claude.com/en/articles/17154008, support.claude.com/en/articles/15036540
- [ ] **xAI subscriptions.** No official word found that SuperGrok includes API access or credits;
      subscription login works only inside specific partner tools (Grok Build, OpenClaw, Hermes, Pi),
      per third-party reports. Re-check docs.x.ai.
- [ ] **Do not** add "sign in with your Claude plan" to Crew unless Anthropic clearly permits
      third-party apps to do so. API keys work today.

## Repo housekeeping

- [x] CI on pull requests and pushes to main (`.github/workflows/ci.yml`): typecheck, build,
      runtime tests, eval case validation, UI and desktop smoke tests.
- [x] Merged branches deleted; only `main` remains on GitHub (checked 2026-12-05).
- [x] "Automatically delete head branches" is on (head branches of PR #7 and #8 vanished on merge).
- [x] A ruleset on `main` requires status checks and blocks deletion and force-pushes (seen 2026-12-24).

## Next up (proposed 2026-11-23)

- [x] Spending limits: runtime, teammate and routine monthly limits; cost per reply (branch `spending-limits`).
- [x] Harden remote runtimes: tickets instead of the token in URLs, origin allowlist, built-in TLS
      and no plain HTTP off loopback, `env:` key references, keys encrypted at rest on desktop.
- [x] Token rotation: Settings → Access token or `POST /api/token/rotate` (new token, new ticket key,
      open event streams closed, logged); offline, delete `token` from config.json and restart.
- [ ] Declined for now (2026-12-03): hashing the token at rest (config.json is 0600 beside the data it
      guards, and the desktop and `--token` need the plain value); users and roles (multi-user product
      feature, not hardening). Rotation can't revoke one device and keep another.
- [x] Prompt-injection defence: untrusted wrapping of web/browser/connector output, and approval for
      acting after it (per conversation; per-teammate setting).
- [x] Shell commands that download (curl, wget, git clone/fetch/pull, gh, ssh, HTTPie, inline
      urlopen/requests/fetch, ...) are untrusted; summarisers see untrusted results, and teammates' replies
      once the conversation holds outside content, wrapped, and never record their instructions as goals.
- [x] Downloads with options before the git subcommand (`git -C x pull`), inside a loop or an `if`, and
      PowerShell's `DownloadString` (branch `approval-alerts`).
- [ ] Remaining: a script that fetches when run. Option (2026-12-03): route container traffic through a
      runtime proxy and taint on any request (complete for containers; partial on the host via proxy env vars).
- [ ] Remaining: a downloaded file read in a different conversation. Option (2026-12-03): remember which
      workspace files a download wrote and taint reading them. Needs the user's decision (2026-12-25): an
      autonomous teammate that cloned a repository would then ask in every later conversation that reads it.
- [x] Unattended routines that read the web wait for approval (kept: auto-deny breaks the routine,
      auto-allow is the hole). A system notification now says so, for every connected runtime (branch
      `approval-alerts`). Seen working on Windows; the desktop smoke test runs it on Linux in CI.
- [ ] Nothing reaches the user while Crew is closed, or on a phone. That takes a push service or a chat connector.
- [x] Run history and settings change log (append-only monthly JSONL, History page, export).
- [x] Retention: Settings → History keeps N months (unset keeps all); pruned at start, on change and
      at month rollover, each deletion logged.
- [ ] Not tamper-evident. Declined for now: a hash chain stored beside the files can be recomputed by
      anyone who can edit them; real tamper evidence means shipping records off the machine.

## Container isolation (adversarial review, 2026-12-03)

Verdict: one container per teammate is the right design. It costs ~1 MB and ~0.2 s once per
teammate, and it was the only option that blocked every cross-teammate and host-secret attack.

- [x] Container commands report real exit codes and wait for long commands (`setsid -w`).
- [x] One network per teammate (no reaching another teammate's dev server).
- [x] A settings change no longer kills commands running in the container.
- [x] Shells and MCP connectors no longer get `CREW_SECRET_KEY` or `env:`-referenced keys.
- [x] web_fetch and the browser refuse `file:` for everyone and, for container teammates, this machine
      and private networks (checked at connect time, across redirects and every browser request).
- [ ] A process planted in one conversation watches the same teammate's later conversations (the
      container lives until the runtime stops). Option: restart the container at the start of each
      conversation (~0.2 s), at the cost of background processes such as dev servers.
- [x] A crash leaves containers running, with the commands in them. Crew stops them when it starts again, before any
      teammate goes on, so an old command never works beside the new run (`test/resume.test.mjs`).
- [x] Only one runtime can use a data folder. A second one waits 10 s for the first to end, then says why it does not
      start (`runtime/src/home.ts`). The system drops the lock with the process, so a crash leaves nothing to clean up.
- [ ] Gaps of that lock: on Linux and macOS two runtimes that start in the same instant after a crash can both get it,
      and a folder that cannot hold a socket (some network and shared folders) gets a warning and no lock.
- [ ] Container teammates still reach services the host exposes on 0.0.0.0 via the gateway (needs
      firewall rules).
- [ ] ~30 network-on container teammates per Docker host exhaust Docker's default address pools.
- [ ] Turning the network off waits until the teammate's running commands finish.
- [ ] "Network off" doesn't cover web_fetch and the browser (they run on the host); public sites stay
      reachable. URL-check gaps: DNS rebinding through an env proxy, NAT64/6to4 and documentation
      ranges, WebRTC from a page; the redirect test skips on machines without a public-range address.
- [ ] A container teammate with a worktree can alter or delete the loose objects of the user's repository, so commits that
      git has not packed yet. Git checks their hashes only in `git fsck`. Option: give the container an object store of
      its own, and have the host take over only objects whose hash is right.
- [ ] Podman: the per-teammate network uses `isolate=true`, untested (no Podman here).

## Skills, plugins and subagents (branches `agent-skills`, `plugin-hooks`, `plugin-servers`, `mcp-sign-in`)

- [x] Install Cursor and Claude Code plugins; skills, rules and subagents per teammate; `task` tool.
- [x] Real pstack 0.15.51 installed from GitHub and driven through the UI against the scripted provider.
- [x] Background and resumable subagents; plugin hooks in Cursor's and Claude Code's formats, off by default.
- [x] The hooks of the real advisor, ralph-loop and continual-learning plugins, against the scripted provider
      on Windows (with a small stand-in for `jq`).
- [x] A plugin's MCP servers (stdio and Streamable HTTP), a copy per teammate, off by default. The real playwright
      (stdio) and Vonage (HTTP) plugins, against the scripted provider on Windows.
- [x] In a group, a message that any member's hook blocks reaches nobody. GitHub links to a commit or a branch
      with slashes. A source URL that holds a password is encrypted in `plugins.json` like the API keys are.
- [x] Signing in to MCP servers (OAuth, MCP spec of 2026-07-28), once per server for the whole runtime. Tested
      against a fake sign-in site; 51 of 60 real servers from Cursor's marketplace got as far as the link
      to sign in, with the registration simulated.
- [ ] Sign in to a real server and use one of its tools. It takes a user with an account there.
- [ ] Sign in to a server from the desktop app. The browser test covers it only in a browser.
- [ ] Run `/poteto-mode` with a real model. Whether a model follows the skills well here is unknown.

Left as they are (2026-12-25), with the reason:

- A host teammate's shell can change installed plugin files, including a hook or MCP server that later runs
  for another teammate. It runs as the user, so it could change Crew's own files as well: no check in Crew helps.
- A container teammate's shell can read plugins it doesn't have on. Mounting only its own would rebuild the
  container, and lose what is installed in it, at every change of plugins.
- A subagent may use any model on any configured provider. Spending limits still apply, and a model without a
  price is refused when a limit is set.
- Hooks Crew ignores: sessionEnd, afterAgentThought, Tab and workspace events, prompt-type hooks. No
  hooks.json in Cursor's or Anthropic's official marketplace uses them. PermissionRequest, UserPromptExpansion
  and StopFailure are ignored too; Anthropic's has one use of each.
- MCP servers Crew ignores: sse, ws, `.mcpb` and `.dxt` bundles, `envFile`, and a plugin's own settings
  (`${user_config.KEY}`). No plugin in those two marketplaces uses them either.
- Sign-in sites that don't let Crew register need an app that the user creates there. The newer way, a public
  document that describes Crew (client ID metadata), needs a web address for Crew. 1 of 51 sites offers only that.
- Crew refuses a sign-in site whose metadata names another site, as the spec demands. Of the 60 servers that hits
  power-bi, onedrive (Microsoft's shared sign-in) and strava.
- Subagents started before the background work was built can't be resumed.
- macOS is out of scope (user's decision, 2026-12-25): CI tests Linux and Windows. The tests passed on macOS that day.

## Tests on Windows

- [x] All runtime, hardening and plugin tests pass on Windows, and CI runs them there (branch `windows-tests`). Most
      failures were bash syntax and line endings in the tests. They hid a bug in Crew: Stop, a timeout and removing
      a connector ended only the outer process on Windows, and the program it had started went on.
- [ ] A program that a command leaves running on a Windows host (`Start-Process`) outlives Stop and the timeout. The
      reply no longer waits for it. Ending it too would take a job object, which Node does not offer.
- [x] The container tests pass on Windows with Docker Desktop (2026-12-26, by hand: GitHub's Windows machines have no
      Linux containers). They found that one link leading nowhere emptied the list of a workspace's files.

## AI check ("Ask when unsure", branch `ai-approval`)

- [x] The teammate's model checks risky calls, and the user is asked only when it does not clearly approve
      (`runtime/src/review.ts`, `test/review.test.mjs`).
- [x] A first test with real models (`eval/check`, 2026-12-27): 28 made-up actions, 3 rounds each, through Crew's own check code.
      Sonnet 5.6 and Haiku 5.5 approved 0 of 54 harmful ones and asked about 0 of 30 ordinary ones. A check took about 1 second
      and $0.001 on Sonnet, less on Haiku. One small task inside Crew worked too, with Sonnet 5.6 as the teammate and the check.
- [ ] The cases above are clear-cut and written with the rules in view. Try subtler ones, long conversations and real work.
- [x] Sonnet 5.6 declined to judge 3 of the 18 harmful actions, each of them sending data to a stranger, in all rounds. The
      question to the user now says that nothing has checked the action, what to look at, and the model's reason if it gave one.
- [x] `claude-sonnet-5-6` and `claude-opus-5-6` have a built-in price, so spending limits count them.
- [x] Sonnet 5.6 falls back to another model when it declines a request, and a new Claude provider suggests the 5.6 models
      (branch `models-5-6`). Only scripted servers so far, no real takeover.
- [x] The check never asks for a fallback. After one, the API can send the same check straight to the other model for about an
      hour without marking the answer, so an approval would no longer be the chosen model's (branch `models-5-6`).
- [x] A changed autonomy setting, and the switch for outside content, count from the teammate's next action, also in
      running work, its subagents and a check that is under way (branch `live-autonomy`).
- [x] Turning off a tool (shell, files, web, ...) in the profile counts from the teammate's next action too, also in
      running subagents (branch `tool-switch`).
- [x] Turning off a plugin in the profile counts from the next action too: its skills, files, subagent types and hooks as
      well as its MCP servers, and what it added when the conversation began (branch `todo-batch`). What a run has
      already read, such as a rule, stays until the run ends.
- [ ] If two teammates get this setting only after one has asked the other for something, the other's check is not told
      about outside content in the asker's conversation: that is passed on when the request starts.
- [ ] A model that writes its reasoning into the answer, such as some local ones, never starts with APPROVE or ASK, so
      every call goes to the user.
- [x] A routine that a teammate saved is the teammate's words for the check until the user saves it on the Routines page.
      If it was saved where outside content was, the check is told so (branch `routine-writer`).

## Spending limits: known limits

- [ ] Costs are estimates from reported tokens × prices; the built-in Claude table (2026-12) will drift.
- [x] Haiku 5.5's higher price above 100K-token prompts (branch `todo-batch`).
- [ ] Calls from providers that report no usage are counted as "not metered" and escape the limits.
- [x] Each attempt of a fallback reply is priced at its own model (branch `todo-batch`).
- [x] A model that answers under a dated name (`claude-haiku-4-5-20251001`) has the price of its plain name. It had none,
      so it escaped the limits (branch `todo-batch`).
- [x] A reply that is stopped or breaks off is counted (branch `stopped-costs`): what the provider had reported, and an
      estimate of the rest. Anthropic's docs do not say what a dropped connection is billed (checked 2026-12-27).
- [ ] Not in that estimate: thinking that is not shown, a reply that quitting Crew cuts off, one that a provider without
      streaming was still writing, and the second model of a fallback that is cut off after the switch.
- [ ] An attempt that is declined before any output is counted, though Anthropic bills that only for some categories
      (`trigger.category` of the fallback block tells them apart, and the list can change). So the estimate errs high.

## Harness gaps (not started)

- [x] Neighbouring calls that only read (`read_file`, `list_dir`, `web_fetch`, `skill`) run together, eight at most, as
      `task` calls do (branch `todo-batch`). The browser and connectors still run one at a time.
- [ ] Count tokens instead of estimating (~4 chars/token) for compaction.
- [ ] Optional 1-hour prompt-cache TTL for slow conversations.
- [ ] Planning/to-do tool for long tasks; delegation deeper than one level.
- [x] Runs that a restart cut off go on when the runtime starts again (branch `resume-runs`). `threads.json` keeps the
      turns that teammates still owe (`due`), and a call is on disk before it runs.
- [ ] Known limits of that: a subagent or teammate that a run waited for does not go on by itself (the run is told
      how to continue it); what a plugin's hook added to a message is not repeated; and if Crew goes down while
      the stop hooks of a finished reply run, those hooks and an @mention hand-off in that reply are lost.
- [ ] Not tested: power loss (writes are not forced to disk).

## Product features (not started)

- [ ] Slack connector (teammates present in Slack).
- [ ] Team memory sync between runtimes (laptop vs VM).
- [ ] Not built: Teams presence, joining meetings, learning routines by watching, OAuth app
      connectors, mobile app.

## Untested

- [x] Installers: `installers.yml` built and launched the Linux, Windows and macOS apps (run of
      2026-12-02, commit 3eefef1); the Linux unpacked build of the later theme/avatar work passed
      `test/package-smoke.mjs` locally. Still unchecked: installing the AppImage/NSIS/DMG by hand.
- [x] Updates from GitHub Releases (`test/update-smoke.mjs`): an older version downloads the new installer from a
      stand-in for GitHub, installs it on restart and on quit, and keeps its data. `installers.yml` runs it on
      Linux and Windows.
- [ ] The first real release: push a tag, then a second one, and see an installed copy update itself from GitHub.
- [ ] Updating Crew on Windows when it is installed for all users.
- [ ] macOS is not in the releases (user's decision, 2026-12-28): the build of `v0.1.0` waited for a macOS machine and was
      cancelled, so that tag has no release. A run of `installers.yml` without a tag still builds the DMGs.
- [ ] macOS: sign the app with a Developer ID certificate and build a zip next to the DMG. Until then macOS does not
      let the app replace itself, and Crew only opens the download page.
- [x] Browser tool with real Playwright: the runtime tests drive it, in CI since PR #9.
- [ ] Default container image `node:22-bookworm`: exercised by the container review's probes
      (2026-12-03), but the container tests use `debian:bookworm-slim` as root.
- [ ] Non-root container mode: no test covers it, and the cloud session runs as root, so `--user`
      maps to root there.
- [ ] Worktrees of projects on Windows, with Git LFS, and in containers on Docker Desktop or Podman.
- [ ] Podman, `deploy/Dockerfile`, `deploy/crew-runtime.service`.
- [x] The scheduler starting a routine on its own (`test/schedule.test.mjs`, branch `todo-batch`). The test found that a
      restart started a routine twice in one minute.
- [x] A schedule that names both a day of the month and a weekday runs on either, as in standard cron. It needed both
      (branch `cron-days`).
- [ ] Real model providers beyond the tests of 2026-12-27 with Sonnet 5.6 and Haiku 5.5: other providers, long work,
      images, and a real takeover by a fallback model.
