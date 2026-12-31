export interface Provider {
  id: string;
  name: string;
  /** "openai" = any OpenAI-compatible /chat/completions endpoint (xAI, OpenAI, OpenRouter, Ollama, LM Studio, vLLM…) */
  kind: 'openai' | 'anthropic' | 'copilot';
  /** Copilot only: the service at `baseUrl` that it uses, with `apiKey`. Unset: GitHub's own, on the user's Copilot plan. */
  backend?: { type: 'openai' | 'azure' | 'anthropic'; wireApi?: 'completions' | 'responses' };
  baseUrl: string;
  apiKey?: string;
  /** Send the key raw in this header (e.g. "api-key" for Azure gateways). Default: Bearer / x-api-key. */
  keyHeader?: string;
  hasKey?: boolean;
  models: string[];
  headers?: Record<string, string>;
  stream?: boolean;
  maxTokens?: number;
  /**
   * Anthropic only: retry requests Claude declines on a fallback model (server-side fallbacks).
   * Default: on for api.anthropic.com, off for other hosts.
   */
  fallbacks?: boolean;
  /** USD per million tokens by model id, overriding the built-in table (runtime/src/pricing.ts). */
  prices?: Record<string, Price>;
}

export interface Price {
  input: number;
  output: number;
  /** Defaults to 0.1x input. */
  cacheRead?: number;
  /** Defaults to 1.25x input (5-minute cache). */
  cacheWrite?: number;
  /** Prices of a request whose whole prompt, cached or not, has more tokens than `over`. */
  long?: Omit<Price, 'long'> & { over: number };
}

export interface McpServerCfg {
  name: string;
  /** Full command line of a stdio MCP server, e.g. "npx -y @modelcontextprotocol/server-filesystem /data" */
  command: string;
  enabled: boolean;
}

export interface Connection {
  id: string;
  name: string;
  url: string;
  token: string;
}

export interface Config {
  token: string;
  name: string;
  providers: Provider[];
  mcpServers: McpServerCfg[];
  /** Where teammates search the web. Unset: they can't. */
  search?: SearchCfg;
  /** Other runtimes this one's UI knows about (remote VMs). */
  connections: Connection[];
  sandbox: SandboxCfg;
  /** Estimated context size (tokens) above which older history, or older steps of a run, are summarised. */
  contextTokens: number;
  /** Monthly spending limit for the whole runtime, USD. Unset: no limit. */
  monthlyLimit?: number;
  /** Ask models for their thinking, and keep it in the conversations. */
  showThinking: boolean;
  /** Months of run history to keep, the current one included (1 keeps only this month). Unset: keep all. */
  historyMonths?: number;
  /**
   * Browser origins, besides this runtime's own and loopback ones, allowed to call the API
   * (e.g. "https://crew-vm1.example.com" when another runtime's web UI manages this one).
   */
  allowedOrigins: string[];
}

export interface SearchCfg {
  service: 'tavily' | 'brave' | 'searxng';
  /** SearXNG only: the address of the user's own server. */
  url?: string;
  apiKey?: string;
  hasKey?: boolean;
}

export interface SandboxCfg {
  /** Image for isolated bots; needs bash and coreutils. */
  image: string;
  /** Whether containers get network access. */
  network: boolean;
  /** Run as root inside the container (lets bots apt-get install; on Linux, files they create are root-owned). */
  asRoot: boolean;
}

/** "review": the teammate's model checks each action, and the user is asked when it is not clearly fine (review.ts). */
export type Policy = 'auto' | 'review' | 'ask' | 'readonly';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface BotTools {
  shell: boolean;
  files: boolean;
  web: boolean;
  browser: boolean;
  mcp: boolean;
  team: boolean;
  /** Trusted to append to the shared TEAM.md. */
  teamMemory: boolean;
}

export interface Bot {
  id: string;
  name: string;
  color: string;
  /** Seed for the generated robot avatar. Unset: the bot's id. */
  avatar?: string;
  role: string;
  instructions: string;
  providerId: string;
  model: string;
  policy: Policy;
  /** How hard the model thinks. Unset: the model's default (medium on Claude Opus 5.5). */
  effort?: Effort;
  /** Monthly spending limit for this teammate, USD. Unset: no limit. */
  monthlyLimit?: number;
  /**
   * Once a conversation contains untrusted content (web pages, browser, connector output), ask before
   * actions that change things or persist. Default on.
   */
  guard?: boolean;
  /** Where shell commands run: on the runtime host, or in this bot's own container. */
  isolation: 'host' | 'container';
  /** Ids of the projects it works on, besides those of every teammate. */
  projects?: string[];
  tools: BotTools;
  /** Whose tools for the terminal and files. 'copilot' needs a Copilot provider and no container; unset: Crew's. */
  toolset?: 'crew' | 'copilot';
  /** Names of installed plugins whose skills, rules and subagents this teammate can use. */
  plugins?: string[];
  createdAt: number;
}

/** A folder of the runtime's computer that teammates work in, besides their own workspaces. */
export interface Project {
  id: string;
  name: string;
  /** Its full path, without links. */
  dir: string;
  /** Every teammate works on it, also one that is added later. */
  everyone?: true;
  /** Each teammate works in a git worktree of its own, see worktrees.ts. Unset: all work in the folder itself. */
  worktrees?: true;
  createdAt: number;
}

/** A teammate's git worktree of a project. */
export interface Worktree {
  botId: string;
  /** Unset: it is on none. */
  branch?: string;
  /** Commits that are not in what the user has checked out. */
  ahead: number;
  /** Files with changes that are not committed. */
  uncommitted: number;
}

/** A project with what git says about it now. */
export interface ProjectInfo extends Project {
  /** Why its teammates cannot have worktrees. Unset when they can. */
  noWorktrees?: string;
  copies: Worktree[];
}

/** A worktree that nobody needs any more, with work in it that is nowhere else. */
export interface KeptWorktree {
  dir: string;
  branch?: string;
  /** Why Crew did not remove it. */
  why: string;
}

/** Reply to GET /api/projects. */
export interface ProjectList {
  projects: ProjectInfo[];
  kept: KeptWorktree[];
}

export interface Thread {
  id: string;
  title: string;
  /** 'dm' is the one main conversation with a teammate; 'chat' is a further one, on its own topic, and becomes a 'group' when it gets another teammate. */
  kind: 'dm' | 'chat' | 'group' | 'routine' | 'internal';
  members: string[];
  /** Set on a subagent's thread (kind 'internal', one member): the conversation that started it. */
  parentId?: string;
  /** How a subagent was started, so that resuming it gives it the same role and no more rights. */
  setup?: SubagentSetup;
  /** A background subagent that has not reported yet. */
  background?: boolean;
  /** What each teammate's sessionStart hooks returned here, by bot id. An entry means they have run. */
  sessions?: Record<string, SessionPart[]>;
  /** Turns that teammates still owe here, each with the message that asks for it. Kept until the turn ends, so that a restart loses none. */
  due?: { botId: string; messageId: string }[];
  createdAt: number;
  updatedAt: number;
  hops: number;
  /** Rolling summary of the first `count` messages, which are no longer replayed to the models. */
  summary?: { text: string; count: number };
  /** When untrusted content (web, browser, connector output) first entered this conversation. */
  untrustedSince?: number;
  /** The user chose "Allow for this conversation" on an untrusted-content approval. */
  guardOff?: boolean;
}

export interface SubagentSetup {
  /** "plugin:name" of the plugin subagent it runs as. Unset: general purpose. */
  type?: string;
  providerId: string;
  model: string;
  effort?: Effort;
  readonly?: boolean;
}

export type ToolStatus = 'pending' | 'approval' | 'running' | 'done' | 'error' | 'denied';

/** The AI check of a call. While it is `checking`, the call is `pending`. */
export interface Review {
  verdict: 'checking' | 'approve' | 'ask';
  /** For the user. */
  reason?: string;
}

/** When a step ran, by the runtime's clock. Without `ended` it still runs, or was cut off. */
interface Timed {
  started?: number;
  ended?: number;
}

export type Part =
  | { type: 'text'; text: string }
  /** What the model wrote between tool calls: a progress note, or its thinking as far as the provider shows it. For the user, not replayed as text. */
  | ({ type: 'note'; text: string; thinking?: true } & Timed)
  /** Its time leaves out checks and approval. */
  | ({
      type: 'tool';
      id: string;
      name: string;
      args: string;
      result?: string;
      status: ToolStatus;
      approvalId?: string;
      images?: string[];
      /** The subagent's thread, for a `task` call. */
      threadId?: string;
      /** The result came from outside (web, browser, connector): sent to the model as untrusted data. */
      untrusted?: boolean;
      /** Approval was required because the conversation contains untrusted content. */
      guard?: boolean;
      /** Why a plugin's hook asked for approval or blocked the call, for the user. */
      hook?: string;
      /** Unset: no AI check was made. */
      review?: Review;
      /** The user's answer when approval was asked. */
      decision?: 'approve' | 'deny' | 'always' | 'conversation';
    } & Timed);

/** A file that the user added to a message. */
export interface Attachment {
  /** Also its file name, in Crew's store and in the workspaces; see attachments.ts. */
  id: string;
  name: string;
  size: number;
  /** Set for an image, which the models get with the message. */
  mediaType?: string;
}

export interface Message {
  id: string;
  threadId: string;
  ts: number;
  author: { type: 'user' | 'bot' | 'system'; id?: string; name: string };
  /** Set when Crew posted this by itself: neither a person nor a teammate wrote it. */
  auto?: AutoSource;
  /** Set on a routine's instructions when a teammate wrote them and the user had not saved them: see Routine. */
  byTeammate?: Routine['byTeammate'];
  /** A plugin's hook kept this message from the models, for this reason. */
  blocked?: string;
  parts: Part[];
  files?: Attachment[];
  status: 'streaming' | 'done' | 'error' | 'stopped';
  /** A restart of the runtime cut this run off, and it has not gone on. `status` is then 'stopped'. */
  cut?: boolean;
  /** Where this run went on after a restart: indexes into `parts`. */
  restarts?: number[];
  error?: string;
  /** Index into `parts` where each model call of this run began. */
  stepStarts?: number[];
  /** Messages that arrived during this run, each with the model call (index into `stepStarts`) that first saw it. */
  joined?: { id: string; step: number }[];
  /** Earlier steps of this run, folded into a summary: parts before `upTo` are no longer sent to the model. */
  runSummary?: { text: string; upTo: number };
  /** Fallback when summarising failed: tool outputs before this part index are no longer sent. */
  clearedUpTo?: number;
  usage?: Usage;
  /** What this run cost in USD, when the model's price is known. */
  cost?: number;
  /** Set when the run stopped at a spending limit; `status` is then 'error'. */
  limited?: boolean;
  /** Model the provider reported serving this run's last call, and why that call stopped. */
  model?: string;
  stopReason?: string;
  /** Set when the model declined; `status` is then 'error'. */
  refusal?: { category?: string | null; explanation?: string };
  /** When the present step of the run began. */
  stepAt?: number;
  /** Provider content that must be replayed verbatim: Anthropic thinking blocks, or Responses API output items. */
  raw?: { kind: 'anthropic' | 'openai'; steps: (unknown[] | null)[] };
}

export type AutoSource =
  /** A plugin's stop hook asked the teammate to go on. */
  | { by: 'hook'; plugin: string }
  /** A background subagent finished. */
  | { by: 'subagent'; threadId: string; status: 'done' | 'error' | 'stopped'; untrusted?: boolean };

/** Token usage, summed over every model call in a run. `input` excludes cache reads and writes. */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  calls: number;
}
/** What one plugin added when a conversation began. */
export interface SessionPart {
  /** Unset in conversations of earlier versions, which kept a single part for all plugins, not in a list. */
  plugin?: string;
  context?: string;
  env?: Record<string, string>;
}

export type Tokens = Omit<Usage, 'calls'>;

export interface Routine {
  id: string;
  name: string;
  botId: string;
  prompt: string;
  /** A teammate wrote the prompt, and the user has not saved it since. `outside`: that conversation held content from outside. */
  byTeammate?: { outside: boolean };
  /** 5-field cron in the runtime's local time; empty = manual only. */
  cron: string;
  enabled: boolean;
  threadId?: string;
  lastRun?: number;
  /** Monthly spending limit for this routine's runs, USD. Unset: no limit. */
  monthlyLimit?: number;
}

export type BotStatus = 'idle' | 'working' | 'approval';

/** A tool call that waits for the user's answer. Its arguments stay out: this is shown in system notifications. */
export interface WaitingCall {
  id: string;
  threadId: string;
  /** The conversation's title. */
  title: string;
  /** The teammate's name. */
  bot: string;
  tool: string;
}

export interface StatusSnapshot {
  bots: Record<string, BotStatus>;
  threads: string[];
  /** Missing from runtimes older than this field. */
  approvals?: WaitingCall[];
}

export interface RuntimeInfo {
  name: string;
  version: string;
  platform: string;
  hostname: string;
  home: string;
  mcp: { name: string; status: string; tools: number; error?: string }[];
  sandbox: { available: boolean; engine: string; version: string };
}

export type ServerEvent =
  | { type: 'message'; message: Message }
  | { type: 'delta'; threadId: string; messageId: string; text: string }
  /** As `delta`, for thinking. With `started` it begins a new note. */
  | { type: 'thinking'; threadId: string; messageId: string; text: string; started?: number }
  | { type: 'changed'; what: 'bots' | 'threads' | 'routines' | 'config' | 'plugins' | 'projects' }
  | { type: 'status'; status: StatusSnapshot };

/** Spending this calendar month, USD (runtime/src/pricing.ts). */
export interface Ledger {
  /** Calendar month in the runtime's local time, e.g. "2026-11". Spending resets when it changes. */
  month: string;
  total: number;
  bots: Record<string, number>;
  routines: Record<string, number>;
  /** Models used this month with no known price: their spending is not counted or limited. */
  unpriced: Record<string, number>; // model -> tokens
  /** Models whose provider reported no token usage: calls counted, cost unknown. */
  unmetered?: Record<string, number>; // model -> calls
}

/** An installed plugin, as stored in plugins.json. Its files are in plugins/<name>/ under the data dir. */
export interface PluginRecord {
  /** From the plugin's manifest. Also its folder name. */
  name: string;
  /** What the user installed from: a git URL, a GitHub tree URL, owner/repo[/path], or a folder on the runtime. */
  source: string;
  /** Which plugin of a marketplace source this is. */
  entry?: string;
  /** Commit installed, for git sources. */
  commit?: string;
  installedAt: number;
  /** The user let this plugin's hooks run. Off until then: hooks are the plugin's own commands. */
  hooksOn?: boolean;
  /** The user let this plugin's MCP servers run. Off until then. */
  serversOn?: boolean;
}

/** That the user signed in to a plugin's MCP server, as stored (encrypted like the API keys are) in signIns.json. */
export interface SignIn {
  /** New for each sign-in. */
  id: string;
  plugin: string;
  server: string;
  /** The server's URL, and as the plugin wrote it. The tokens go nowhere else. */
  url: string;
  raw: string;
  /** What the sign-in site calls the server. */
  resource: string;
  /** Host the user signed in at. */
  site: string;
  /** Its endpoints. */
  token: string;
  revoke?: string;
  client: { id: string; secret?: string; method: 'none' | 'client_secret_post' | 'client_secret_basic' };
  scope?: string;
  access: string;
  refresh?: string;
  expiresAt?: number;
}

/** A skill as listed to the user. `/name` and `/plugin:name` in a message both load it. */
export interface SkillInfo {
  name: string;
  description: string;
  /** The plugin it comes from. Unset for a skill in the teammate's own workspace. */
  plugin?: string;
  /** Teammates may load it on their own when it fits; otherwise only when the user or another skill names it. */
  auto: boolean;
}

/** An installed plugin with what Crew found in it. */
export interface PluginInfo extends PluginRecord {
  title: string;
  description: string;
  version?: string;
  skills: SkillInfo[];
  agents: { name: string; description: string }[];
  rules: { name: string; description: string; always: boolean }[];
  /** Commands it runs at points of a teammate's work, when `hooksOn`. */
  hooks: { event: string; command: string }[];
  /** How its last failed hook failed, since the runtime started. */
  hookError?: string;
  /**
   * Its MCP servers: the command or URL as the plugin wrote it, and why it does not run for a teammate that should have it.
   * `signIn` is there for a server the user can sign in to: whether they did, or have to again to allow it more.
   */
  servers: { name: string; runs: string; error?: string; signIn?: 'in' | 'again' | 'out' }[];
  /** Parts of the plugin Crew does not run, e.g. "sessionEnd hook". */
  ignored: string[];
}

/** Reply to POST /api/plugins: the installed plugin, or the plugins to pick from when the source is a marketplace. */
export type PluginInstall = { installed: PluginInfo } | { choose: { name: string; description: string }[] };
