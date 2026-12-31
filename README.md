# Crew

AI teammates that do real work on a computer — yours, or a remote VM — using any model provider.

![Group chat](docs/group-chat.png)

## How it fits together

```
┌─ Desktop app (Electron) ─┐        ┌─ Remote VM ───────────────┐
│  UI ── local runtime     │──HTTP──│  runtime (same single file) │
│        (child process)   │  +SSE  │  bots · workspaces · cron   │
└──────────────────────────┘        └────────────────────────────┘
```

One **runtime** (`dist/crew-runtime.mjs`, a single dependency-free Node file) owns everything a bot
needs: the agent loop, tools, workspaces, memory, routines and the HTTP/SSE API. The desktop app
starts one locally and can connect to any number of remote ones. A bot lives on exactly one runtime;
"local vs. remote" is just which runtime you create it on (or copy it to).

| Feature | What it does |
|---|---|
| Teammates | Named bots with a role, instructions, model, autonomy level and capabilities. Templates included. |
| Own computer | Terminal, workspace files, web fetch, web search (needs a service, see [Web search](#web-search)), optional headless browser (Playwright). |
| Work on code | Search by content or file name, reading any part of a long file, several edits of a file in one step (all or none), and commands that run in the background until the reply ends. A project's `AGENTS.md` is added to the first file of it that a teammate opens in a reply. |
| To-do lists | For longer work a teammate writes a to-do list, which you see in the chat with what is done and what it is on. It stays known when older steps are summarised. Each teammate and subagent has its own in each conversation. |
| Writing while it works | You can send a message while a teammate works. It reads the message at its next step, and the chat shows whether it has. Press **Read now** on the message to stop what the model is thinking or writing and start that step again with the message. What the model had not finished is lost, and its tokens still count. This does not interrupt a running command, except one that Copilot's own tools run in the background: it ends whenever the teammate reads a message during a reply. A message that is still unread when the reply ends gets a reply of its own. |
| Local or remote | Built-in local runtime; connect remote VMs from Settings; switch in the top-left menu; copy a bot across. |
| Any model | OpenAI-compatible (xAI/Grok, OpenAI, OpenRouter, Ollama, LM Studio, vLLM, gateways) or Anthropic-compatible. Per-bot provider + model. Keys stay on the runtime. |
| GitHub Copilot CLI | A provider that runs the installed Copilot CLI, on your Copilot plan or with your own Azure, OpenAI-compatible or Anthropic key. Copilot does the thinking. Each teammate uses either Crew's tools or Copilot's own, and both go through your approvals, limits and history. See [GitHub Copilot CLI](#github-copilot-cli). |
| Teamwork | Group chats with a lead and `@mention` hand-offs; `ask_teammate` delegation from any chat (visible as its own thread). |
| Skills and plugins | Installs plugins in the Cursor or Claude Code format from GitHub, a git URL or a folder on the runtime (Settings → Plugins), turned on per teammate. Type `/` in a chat to pick a skill. See [Skills and plugins](#skills-and-plugins). |
| Projects | A teammate works in its own private workspace. To have teammates work on your code, add its folder once, in Settings → Projects or in a profile, by full path on the runtime's computer, and choose who works on it: some teammates, or all, also ones you add later. Their file tools, search and shell then use it, and they take it to be what you mean by "the project". In a git repository each teammate gets its own copy by default, so that nobody overwrites anybody. See [Projects](#projects). |
| Threads | Besides the main direct message, you can have more threads with a teammate, each with its own history: press **New thread** in the chat, or ask the teammate to open one and work on something there. All of a teammate's threads share its workspace and memory. Press **Invite** to bring more teammates into a thread or group chat: they can read what was said so far, and answer when you @mention them. |
| Files and images | Attach files to a message with the paperclip, by dropping them on the chat, or by pasting a screenshot. Images (PNG, JPEG, GIF, WebP, up to 5 MB) go straight to models that take them. Every teammate that gets the message gets a copy of each file (up to 25 MB) in `attachments/` in its workspace, which stays there when you delete the thread. Files count as content from outside, like web pages; a screenshot you paste does not. |
| Subagents | A teammate can split work with the `task` tool: up to 8 subagents at once, two levels deep, each in its own read-only thread. They share the teammate's workspace, permissions, approvals and spending limits, and Stop stops them all. A subagent can work in the background and report in the chat when it is done, and the teammate can continue one later. |
| Routines | Saved prompts run on a cron schedule or on demand; bots can save routines themselves. |
| Restarts | Work that quitting, an update or a crash cuts off goes on when the runtime starts again: replies, routines, background subagents and messages that waited their turn. A run continues after its last finished step, in the same message. A command that was running is not repeated by Crew: the teammate is told that it may have taken effect, and to check first. A call that waited for approval has not run; the teammate is told so and can ask again. After more than a day off, or a fourth restart during the same run, Crew leaves it and says so in the conversation. To keep work from going on, press Stop before you quit. |
| Memory | Per-bot `MEMORY.md` (written by the bot, editable by you) plus a shared, read-mostly `TEAM.md` per runtime that every bot reads. Only bots marked "Team memory writer" can append to it. |
| Long threads & long tasks | Past a context budget (Settings → Context, default 32k tokens, estimated) older messages fold into a rolling thread summary, and older *steps of a running task* fold into a summary the bot writes itself. If that summary fails, old tool outputs are cleared instead. When a model says that a request is too long, Crew shortens it and tries again, up to three times, and until it restarts it summarises sooner for that model. The full history stays visible in the UI. |
| Prompt caching | Prompts are built to be byte-stable across a run: a two-part system prompt (stable first, memory/summary second), no clock time, a fixed tool order. Anthropic-format providers get explicit `cache_control` breakpoints; OpenAI-compatible providers rely on their automatic prefix caching. Token usage, including cache hits, is shown on each reply. |
| Images | `read_file` on a PNG/JPEG/GIF/WebP, browser screenshots and MCP image results are shown to the model during the run that produced them. Models that reject images get the request retried without them, and are remembered. |
| Step times | Thinking, tool calls and silent waits for the model show how long they have been running, and thinking and tool calls keep the time they took. A tool call's time leaves out checks and your approval. |
| Thinking | What a model thinks shows folded in the conversation, above the tool call or answer it led to (Settings → Thinking, on by default). How much depends on the provider: Claude and OpenAI's Responses API give a summary, many OpenAI-compatible servers the model's own text, and OpenAI's chat completions nothing. It is kept with the conversation, up to 20,000 characters a stretch, is never sent back as text, and is no proof of what a teammate did: its tool calls are. |
| Claude 5 models | Thinking blocks are kept and replayed exactly as received (the API requires this in tool loops), with `drop_block` so blocks invalidated by Crew's own history edits are dropped rather than failing the request. With thinking turned off (below), the short notes that the newer models write between tool calls still show in the chat. Each teammate has an **effort** setting (Opus 5.5 and 5.6, Sonnet 5.6 and Haiku 5.5 default to medium). Requests Claude declines are shown as declined, and on the Claude API are retried on a fallback model (toggle per provider), except the AI check of "Ask when unsure", which only the teammate's own model may answer. Beta features a model or gateway rejects are switched off for that model automatically. |
| Isolation | Per bot: **Own container** (Docker or Podman; only that bot's workspace and projects are mounted, plus the installed plugins read-only) or **Host**. New bots default to a container when an engine is running. |
| Connectors | Stdio MCP servers configured per runtime, and the MCP servers (stdio or HTTP) of a teammate's plugins. |
| Controls | Ask first / Ask when unsure / Autonomous / Read-only per bot, inline approvals, Stop. With "Ask when unsure", the teammate's own model checks each command, file change and connector call before it runs. It approves what is clearly safe and part of your request, and the chat shows why. It asks you about the rest, and also when the check fails, takes longer than 60 seconds, is cut off or declined, or gives no clear answer. It never refuses an action by itself. Each check is one more model call, and its cost counts like the others. |
| Notifications | A system notification when a teammate on any connected runtime waits for your approval, so an overnight routine doesn't wait unseen. It names the teammate, the tool and the conversation, never the command; a click opens that conversation, and an answer from anywhere removes it. On by default in the desktop app, also while it sits in the tray. In a browser, turn it on in Settings → Notifications and keep the tab open. |
| Prompt-injection defence | Output from web search, web fetch, the browser and MCP connectors reaches the model wrapped as `<untrusted>` data, with a standing rule never to follow instructions in it. So does the output of shell commands that download: `curl`, `wget`, `git clone`/`fetch`/`pull` (also as `git -C repo pull`, or inside a loop), `gh`, `ssh`, `scp`, `rsync`, `nc`, HTTPie, PowerShell's `Invoke-WebRequest`, and inline fetches such as Python `urlopen` or `requests.get` and Node `fetch(` (a container with the network off is exempt). Once a conversation contains such content, commands, file changes, connector calls, memory writes, routines and delegation need approval even for autonomous teammates ("Allow for this conversation" or a per-teammate setting turns it off). A teammate set to "Ask when unsure" lets its AI check decide which of these need you. That check sees what you wrote, the teammate's profile, the earlier calls of the run and the action. It never sees what pages, connectors or other tools returned, because that could carry instructions meant for the check. When such a teammate asks another one for something, or is asked, the other conversation counts as holding outside content too. Conversation summaries keep that content marked as outside data, and the approvals stay on after summarising. Not covered: downloads by other means, such as a script file that fetches when run, and a downloaded file read in a different conversation. |
| History | Every run (who, where, what started it, outcome, each tool call, what the AI check said and what you answered, cost) and every settings change (which fields; old and new values only for autonomy, isolation, limits, model and similar, never API keys or instructions) go to append-only monthly files in `history/`. The History page reads them and exports a month. Tool calls keep their first 300 characters of arguments, which can include sensitive data, so Settings → History can limit how many months are kept (`historyMonths`; 1 keeps only the current month). Older month files are deleted at startup, when the setting changes, and when a new month begins, and each deletion is logged as a `history.prune` change. Unset keeps everything. |
| Spending limits | Each reply shows its cost. Monthly USD limits for the whole runtime (Settings → Spending), each teammate (profile) and each routine; checked before every model call, so a run stops at most one call past the limit and says why. Claude prices are built in; other models need a price per model on their provider, and are listed as "not counted" until they have one. |

### GitHub Copilot CLI

Install it where the runtime runs (`npm install -g @github/copilot`), then add the provider "GitHub Copilot CLI" in
Settings and pick where its models come from:

- **Your GitHub Copilot plan.** Run `copilot login` once in a terminal on that computer. On a server without a
  browser or keyring, enter a fine-grained GitHub token with the "Copilot Requests" permission instead. "Fetch models"
  lists what your plan offers.
- **Your own key**, for Azure OpenAI, an OpenAI-compatible service or Anthropic. These settings match
  `COPILOT_PROVIDER_TYPE`, `COPILOT_PROVIDER_BASE_URL`, `COPILOT_PROVIDER_API_KEY` and `COPILOT_PROVIDER_WIRE_API`.
  Copilot then runs offline: it contacts your provider and nothing of GitHub.

Each reply starts a Copilot process of its own in an empty folder that is deleted afterwards. From your own Copilot
setup it takes the sign-in and nothing else: no hooks, plugins, MCP servers or instructions, because those would act
without Crew's approvals. A teammate in a container still thinks with the Copilot on the host, while its tools run in
the container. If `copilot` is not on the PATH, set `COPILOT_CLI_PATH`. Behind a proxy, `HTTPS_PROXY` and `NO_PROXY`
of the runtime apply to Copilot too.

**Crew's tools or Copilot's.** A teammate's profile has this choice under Capabilities.

| | Crew's tools (default) | Copilot's tools |
|---|---|---|
| Terminal and files | Crew's `shell`, `read_file`, `write_file`, `edit_file`, `list_dir`, `search` | Copilot's `bash` or `powershell`, `view`, `create`, `edit`, `apply_patch`, `rg`, `glob` |
| To-do list | Crew's `todo`, shown in the chat and kept with the conversation | Copilot's `sql`, kept until the reply ends |
| Web, browser, connectors, memory, delegation, skills, subagents | Crew's | Crew's |
| Where they run | host or container | host only; in a container the teammate gets Crew's |

Copilot asks Crew before each call of its own tools. The call then waits for your approval, a plugin's hooks or the AI
check like any other, file tools are refused outside the workspace and projects, and Stop ends a running command. Copilot starts the
calls of one step together, once you have answered all of them. Its remaining tools (its subagents, skills, workflows
and session store) stay off, because Crew has its own or could not test them.

### Projects

In a git repository with at least one commit, each teammate works in its own [git worktree](https://git-scm.com/docs/git-worktree),
on a branch named after it, such as `crew/ada`. It starts from the commit that you have checked out. To take over what
a teammate committed, run `git merge crew/ada` in your folder. Settings → Projects shows who has commits to merge, or
files that are not committed.

- Uncommitted changes in your folder, and files that git ignores such as `.env`, are not in the worktrees.
- When a run starts, Crew brings a worktree without work of its own up to your newest commit. It never merges, rebases or
  resets one that has any.
- If git can't make a worktree, the teammate is told why and leaves the project alone. It does not get your folder instead.
- When a teammate leaves the project or is deleted, or you remove the project, its worktree goes, with the files in it
  that git ignores. One with changes that are not committed stays, and Settings → Projects shows where. A branch goes
  only when you have merged all of it. Your folder is not touched.

In any other folder, or if you choose so, all teammates work in the folder itself and can overwrite each other's work.
When you take a project from a teammate, the file tools refuse it from their next call on. Crew's own data folder can't
be a project, nor a folder that contains it.

### Web search

Choose a service in Settings → Web search. Teammates with "Web" on then get a `web_search` tool.

- **Tavily** works at once, without an account, for a few searches at a time. A free key from app.tavily.com, for which
  you need no credit card, gives 1,000 searches a month.
- **Brave Search** needs an API key and a credit card. It charges above a free amount.
- **SearXNG** is a free search server that you run yourself. Enter its address, and turn on the `json` format in its settings.

What a teammate searches for goes to that service. Its fees don't count in Crew's spending. Results count as outside
content, like web pages.

### Container isolation

Each isolated bot gets one long-lived container named `crew-<bot id>` with its workspace at
`/workspace` and the installed plugins at `/crew/plugins`, read-only. Shell commands run there; timeouts and Stop kill the whole process tree inside it.
The bot's projects are at `/folders/<name>`, and it can change them. What it changes there, such as a build
script, runs as you when you use it yourself. A changed list of projects rebuilds the container
before the next command, once no other command runs in it: what was installed outside `/workspace` and the projects is gone.

In its own worktree a bot can commit, fetch and push from the container. The repository's config, hooks and your branches are
read-only there, so that it can't make git run anything on your computer. So `git stash` fails there, and so do branches
not named `crew/...`. Three limits remain:

- It can alter your commits that git has not packed yet, and git does not notice when it checks them out. If you don't
  trust a bot that far, make a clone its project. `git gc` packs what you have so far.
- It decides what is in its worktree, also some of what git reads there. So merge its branch in your folder, and don't run
  git or scripts in the worktree itself while the bot is on the project.
- Without worktrees it can change all of `.git`, also the hooks, which then run as you.

Quitting Crew stops the containers, and so does the next start after a crash. That also ends what runs in the
background there, such as a dev server. The containers start again when they are needed.
Settings → Containers sets the image (default `node:22-bookworm`), network access and whether to run
as root. If no engine is running, an isolated bot's commands **fail** rather than fall back to the host.

What the container does *not* cover: file tools, web fetch, the browser tool and the MCP servers from
Settings still run on the host. A plugin's MCP server runs in the container when it is a command; one at a
URL is called from the host, under the same address rules as web fetch. File tools are confined to the workspace and projects (symlinks included). Web
fetch and the browser refuse `file:` and other non-web URLs for every bot (`read_file` reads
files). For an isolated bot they also refuse anything that is or resolves to this machine or a private
network: 127/8, 0/8, 10/8, 172.16/12, 192.168/16, 169.254/16 (cloud metadata), 100.64/10, `::1`, `::`,
fc00::/7, fe80::/10 and their IPv4-mapped forms. That holds on every redirect and, in the browser, for
every request a page makes. Host bots keep localhost and private access, e.g. to preview their own dev
server. A bot with "Connectors" enabled can do whatever its MCP servers allow. Containers share the host
kernel — this is strong separation between bots and from your files, not a defence against a
kernel exploit. For that, put the runtime on a dedicated VM.

### Skills and plugins

To use [pstack](https://github.com/cursor/plugins/tree/main/pstack): **Settings → Plugins → Add plugin**,
paste `https://github.com/cursor/plugins/tree/main/pstack`, and turn it on for a teammate. Then start a
message to that teammate with `/poteto-mode`. A link to a whole marketplace, such as `cursor/plugins`,
lists its plugins to choose from, and a link can name a branch, a tag or a full commit id. Installing needs
`git` on the runtime.

- **Skills** (`SKILL.md`) load when you write `/name` or `/plugin:name`. The teammate can also load a
  plugin's skills itself; skills marked `disable-model-invocation` are not listed in its prompt. Nearly
  all of pstack's are marked, so start with the slash command.
- **Subagents** a plugin defines can be used by name in the `task` tool. Cursor model names such as
  `claude-opus-5-5-xhigh-fast` are matched to a model and effort on your providers. A model you don't
  have gives the teammate an error listing the ones you do.
- **Rules** marked always-apply go in the system prompt; the others are listed for the teammate to read.
- **Skills in a workspace** (`skills/`, `.cursor/skills/`, `.agents/skills/`, `.claude/skills/`) load only
  when you write their slash command, because a cloned repository could have planted them.

- **Hooks** are a plugin's own commands that run at points of a teammate's work, such as before a shell
  command or when a reply ends. They are off until you turn them on for that plugin, in **Settings →
  Plugins → Hooks**, which lists every command first.

Hooks run where the teammate's shell does: in its container, or on the runtime's computer, as you, for a
teammate set to Host. A hook can block a call or a message, ask you about a call, change a call's input or
send the teammate on with more work. It cannot skip an approval. In a group, a message that one teammate's
hook blocks reaches none of them. Hooks stay on when you update a plugin.
Crew tells you when the update changed their commands, but not when it changed a script they call.

Many hooks need programs such as `jq` or `bun` on that computer, and Settings shows the last failure. On
Windows they run in the bash that comes with Git. While a teammate has hooks on, Crew writes its
conversations to `.cursor/transcripts/` in its workspace, without tool results or replies that may quote a
web page.

- **MCP servers** of a plugin (`.mcp.json`, `mcp.json` or its manifest) give its teammates more tools. They
  are off until you turn them on for that plugin, in **Settings → Plugins → MCP servers**, which lists every
  command and URL first.

Each teammate that uses the plugin and has "Connectors" on gets its own copy of these servers, started when
it first needs them. A command runs where the teammate's shell does, in its workspace. A URL gets whatever
the teammate sends it. Their tools need approval like those of connectors, a read-only teammate gets none,
and what they return counts as outside content.

A server's settings can name environment variables of the runtime, such as `${GITHUB_TOKEN}`; the ones that
hold Crew's provider keys count as not set. A run waits up to 30 seconds for a server that is starting, and
goes on without it. Settings shows why a server failed, and Crew tries it again in a run a minute or more
later. Like hooks, servers stay on when you update a plugin, and Crew tells you when their list changed.

Most servers at a URL want you to sign in. Settings lists them once a plugin's servers are on:

1. Choose **Sign in**. Crew shows the site you will sign in at and the server that will get the access.
2. Follow the link and sign in there, in your own browser. Crew never sees your password.
3. The site sends you back to Crew, and the server works from each teammate's next run.

One sign-in counts for every teammate that uses the plugin. **Sign out** deletes Crew's tokens and asks the
site to cancel them; removing the plugin, or an update that moves the server to another URL, does the same.
Sign in only if you trust the server with that account. A sign-in site can fail to limit the access to this
one server.

You can sign in when you open Crew at `localhost`, through an SSH tunnel, or over HTTPS. Crew registers itself
at the sign-in site. If a site doesn't allow that, create an app there with the redirect URL
`<address where you open Crew>/oauth/callback`, and set the variables that the plugin names, usually `CLIENT_ID`
and `CLIENT_SECRET`, for the runtime. Plugins that carry an app ID made for Cursor or Claude Code may not work
at such a site.

On Windows a command needs Git, whose bash starts it.

Installing a plugin runs none of its code. Settings lists what Crew left out. A plugin's text still steers
the teammate that uses it, so install only ones you trust.

## Run it

```bash
npm install
npm run build
npm start            # runtime + UI in your browser: open the printed link
npm run desktop      # or the Electron app (npm i -D electron first)
```

## Install the desktop app

Installers are built by GitHub Actions (`.github/workflows/installers.yml`) on each OS, and every
packaged app is launched and checked before upload. Get them from the repo's
[Releases](https://github.com/phase06/dev2test/releases) page. For macOS, which is not in the releases, or for a
build without a version tag, use the **Actions** tab → the latest **installers** run without a tag → **Artifacts**
(sign in to GitHub; kept 14 days). **Run workflow** there starts a new one. To build one yourself: `npm ci && npm run dist`.

The builds are **not code-signed** yet, so each OS warns the first time:

| OS | File | First launch |
|---|---|---|
| Windows | `Crew-<version>-win-x64.exe` | SmartScreen → **More info** → **Run anyway** |
| macOS (Apple silicon / Intel) | `Crew-<version>-mac-arm64.dmg` / `-x64.dmg` | Drag to Applications, then right-click the app → **Open** → **Open**. If macOS says it is damaged: `xattr -cr /Applications/Crew.app` |
| Linux | `Crew-<version>-linux-x86_64.AppImage` | `chmod +x` it and run it |

The app keeps running in the tray/menu bar when its window is closed (teammates keep working);
quit from the tray icon. For container isolation, start Docker Desktop (or Podman) before adding
teammates.

Only one runtime can use a data folder (`$CREW_HOME`) at a time. A second one waits 10 seconds for the first to end, then
says so and does not start. `--token` works while a runtime runs.

### Updates

The app looks for a new version on the Releases page when it starts and every 4 hours. Settings → Updates and the
tray menu can check at any time.

| OS | What happens |
|---|---|
| Windows | Downloads the new version by itself. **Restart to update** in the sidebar installs it at once, or quitting installs it. If you installed Crew for all users, Windows asks for an administrator. |
| Linux | The same. The new AppImage replaces the old one in its folder, which Crew must be able to write to. If the file name has the version in it, the new file has the new name, so rename it to `Crew.AppImage` before you make a shortcut. |
| macOS | No updates while the releases have no macOS version. Settings → Updates says that it could not get one. Install a new build by hand. |

Work in progress goes on after the restart, as described under **Restarts** in the table at the top. Runtimes on
VMs are not updated by this: copy a new `dist/` there.

The app trusts an update because it comes over HTTPS from this GitHub repo and matches a checksum in the same
release. Updates are not code-signed. Whoever can publish a release here can run code on every computer with
the app.

To release a version, set it on a branch and merge that. Then tag `main`:

```bash
npm version patch --no-git-tag-version    # or minor, major; commit, open a pull request, merge
git checkout main && git pull
git tag v<version> && git push origin v<version>    # starts the build, which publishes the release
```

The tag must be `v` and the version in `package.json`. The release is published only when, on Linux and
Windows, the app starts and an older version has updated itself to the new one. A tag with a hyphen,
such as `v1.2.0-beta.1`, is built but not released.

## Put a runtime on a VM

Copy `dist/` to the VM (Node 20+), then:

```bash
node crew-runtime.mjs --name build-vm          # binds 127.0.0.1:4780, prints an "Open:" link with the token
ssh -N -L 4781:127.0.0.1:4780 user@vm          # on your machine
```

In the app: **Settings → Connect remote** and paste `http://127.0.0.1:4781/#token=…`.
`deploy/` has a systemd unit and a Dockerfile.

**Exposing it directly.** The runtime refuses plain HTTP on a non-loopback address. Either serve HTTPS
itself, or terminate TLS in front of it:

```bash
node crew-runtime.mjs --host 0.0.0.0 --tls-cert /etc/crew/cert.pem --tls-key /etc/crew/key.pem
node crew-runtime.mjs --host 127.0.0.1 --allow-insecure-http   # only behind a TLS reverse proxy on the same host
```

What protects a runtime:

- **One access token**, accepted only in the `Authorization` header — never in a URL, where it would
  land in logs and browser history. The "Open:" link carries it in the `#fragment`, which browsers
  don't send. Image and file links and the live event stream use 15-minute, read-only **tickets**
  signed per process (a restart invalidates them).
- **Token rotation.** If the token may have leaked (a screenshot of the "Open:" link, shell history,
  a copied `config.json`), use **Settings → Access token → Rotate access token**, or
  `POST /api/token/rotate`. The old token, every ticket issued with it and every open event stream
  stop working at once; the response carries the new token, shown once in the UI to copy to other
  devices. The browser that rotated it, the desktop app, and (for a remote runtime) this app's saved
  connection switch over by themselves; other browsers and apps need the new token. Each rotation
  is logged in History as `token.rotate`, without the token. Offline: stop the runtime, delete the
  `"token"` line from `$CREW_HOME/config.json`, and start it again; it generates a new one.
- **Origin allowlist.** Browsers may call the API only from the runtime's own origin, loopback (the
  desktop app), or origins added with `--allow-origin` / `CREW_ALLOWED_ORIGINS`. Others get a 403.
- **Provider API keys** never leave the runtime. Enter `env:VAR_NAME` instead of a key to read it from
  the runtime's environment (a systemd `EnvironmentFile`, a container secret) so it is never written
  to disk. The desktop app encrypts keys in `config.json` with a key held in the OS keychain; on Linux
  this needs a real keyring (libsecret/kwallet), otherwise keys stay in plain text, file mode 0600.
  Sign-ins to MCP servers are kept the same way, in `signIns.json`.
  Shell commands, hooks and MCP servers the runtime starts get its environment without the master key
  (`CREW_SECRET_KEY`) or any variable an `env:` key names. A host-mode teammate's shell can still
  read `config.json`, `signIns.json` and anything else the user can; only an own container keeps it out.

Not covered: the access token itself is stored in plain text in `config.json` (mode 0600), and there
is one token per runtime, with no separate users or roles. Rotation replaces that one token for
everyone; it cannot revoke one device and keep another.

## Tests

```bash
npm test                 # runtime end-to-end against a scripted provider (container tests run when Docker is available)
npm run test:ui          # drives the real UI in Chromium across two runtimes (needs playwright)
npm run test:desktop     # launches the Electron shell
npm run test:update      # after npm run dist: an older version updates itself to the one in release/ (Linux; Windows only in CI)
node test/mock-provider.mjs 4999   # a fake provider at http://127.0.0.1:4999/v1 for clicking around
```

## Known limits

- **Host bots are not sandboxed.** A bot set to "Host" runs shell commands as the runtime's OS user.
  Use "Ask first", or prefer a container or VM.
- **The file tools and search work in the teammate's workspace and projects only.** Elsewhere on the computer a Host
  teammate has just the terminal, which adds no `AGENTS.md`. Add the folder as a project instead.
- **An `AGENTS.md` counts as outside content**, also in your own projects, because files cannot prove where they came
  from. So once one is read, even an autonomous teammate asks before it changes things, until you allow it for the
  conversation. A teammate's profile can turn that off.
- **The AI check is a judgement, not a sandbox.** "Ask when unsure" relies on the teammate's own model, which
  can be wrong and can be tricked. It also doesn't know what a tool returned, so it can miss that an
  action rests on something planted there. Use "Ask first" where a mistake would be costly.
- **A changed autonomy setting, and turning off a tool or a plugin, count from the teammate's next action**, also in
  work that is under way and in its subagents. An action that already runs goes on until you press Stop, except that
  "Read-only", turning off Connectors and turning off a plugin end the plugin servers concerned at once. What a run
  has already read from a plugin (its rules, a loaded skill, a subagent's instructions) stays until that run ends. An
  action that waits for your answer still runs if you allow it. Turning on a tool or a plugin and loosening
  "Read-only" count from the next run.
- **Costs are estimates**, from the tokens a provider reports and the prices in Crew. A Claude model that declines a
  request before it writes anything is counted, although Anthropic does not bill that for every kind of refusal. Of a
  reply that you stop, or that breaks off, Crew counts the tokens reported so far and estimates the rest, at about 4
  characters per token. That leaves out thinking that the provider does not show, and it takes no account of cached
  input when the provider reports usage only at the end. A reply is not counted when the provider had not begun to
  answer, or when quitting Crew cut it off.
- **What a Copilot plan costs is not known to Crew.** GitHub bills plans by its own rules, so Crew counts the tokens
  but no money unless you enter prices for the models, and spending limits don't stop such a teammate. With your own
  key they work as for any provider.
- **Copilot CLI adds a little to each reply:** about 2 seconds to start, about 300 MB of memory while it runs, and its
  own instructions in front of Crew's. Each check of "Ask when unsure" and each summary starts one more. It tries a failing request up to five more times before Crew hears of it, which
  took 53 seconds when rate-limited. It is tested with version 1.0.129. Never tried: a real Copilot plan or Azure.
- **Copilot's own tools depend on Copilot asking first.** Crew has it ask through a hook, and stops the reply if a call
  was made without. Another version of Copilot CLI could change how that works, and Crew would notice only after that
  call. As with Crew's own terminal, a command on the host can reach everything your user can. Commands that Copilot
  leaves running end with the reply. Their Windows form is tested only with a stand-in for Copilot.
- **Web search was tested against stand-ins** for the three services. Of the real ones only Tavily without a key has answered, and only to say
  that this address had used up its searches.
- **A routine's schedule is checked every 15 seconds** while Crew runs. A time that passes while it is off or the
  computer sleeps is skipped. As in standard cron, a schedule that names both a day of the month and a weekday runs
  on either: `0 9 1 * 1` is the 1st and every Monday.
- **A routine that a teammate saved counts as the teammate's words** in that check, so it asks you more. The
  Routines page marks it. Once you open it there, read it and save it, it counts as your own words. Routines saved
  by a version of Crew that did not record the writer count as yours.
- **Single user.** One access token per runtime, which can be rotated; no accounts or roles.
- **Plugins:** a container teammate's shell can read every installed plugin, not only the ones it has on,
  and a host teammate's shell can change their files. Such a teammate could change a hook or an MCP server
  that later runs for another one. Scripts inside a plugin need the tools they were written for: pstack's
  bash scripts won't run for a host teammate on Windows.
- **Team memory is per runtime** and not synced between your laptop and a VM.
- **Context size is estimated** (about 4 characters per token, a flat ~1,600 tokens per image), not
  counted. Measured usage is reported in the UI but does not drive compaction.
- **Images are kept only for the run that produced them.** Later turns see a file path and can
  re-open it with `read_file`.
- **Prompt caching with Anthropic uses the default 5-minute TTL.** A reply after a longer pause
  rewrites the cache once. Whether a provider caches at all is up to the provider.
- **Not built:** Slack/Teams presence, joining meetings, learning a routine by watching your screen,
  OAuth-style app connectors (MCP only), mobile app.
- **Untested:** installing the app by hand from each installer, the default container image and non-root container mode
  (tests use `debian:bookworm-slim` as root), Podman, the Dockerfile and systemd unit.
