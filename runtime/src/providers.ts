import type { Effort, Provider, Tokens } from './types';
import { resolveKey } from './secrets';
import { copilotChat, copilotModels } from './copilot';

export interface ToolCall {
  id: string;
  name: string;
  args: string;
}
export interface ImageInput {
  mediaType: string;
  /** base64, no data: prefix */
  data: string;
}
export interface ChatMsg {
  /**
   * System messages are sent first, in order. Keep stable text in the first one and anything that
   * changes between runs in later ones: the first block's end is a cache breakpoint.
   */
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** Images returned by a tool or sent by the user (roles "tool" and "user"). */
  images?: ImageInput[];
  /**
   * Anthropic only: the assistant turn's original content blocks (thinking, text, tool_use, ...),
   * replayed verbatim instead of being rebuilt from content/toolCalls.
   */
  raw?: unknown[];
}
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** A tool that the provider brings and carries out itself, once the run lets it. It works in this folder. */
  builtIn?: { cwd: string };
}
export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  usage?: Tokens;
  /** Anthropic only: what each model that tried used, when the provider tells them apart. `usage` is the sum. */
  attempts?: { model?: string; usage: Tokens }[];
  /** Model id reported by the provider, when it reports one. */
  model?: string;
  /** Why generation stopped, normalised: 'end', 'tool_use', 'max_tokens', 'refusal' or the raw value. */
  stopReason?: string;
  /** Set when stopReason is 'refusal'. */
  refusal?: { category?: string | null; explanation?: string };
  /** Anthropic only: the model declined and another one took over, so `content` may hold words of both. */
  fellBack?: boolean;
  /** Anthropic only: the content blocks to replay for this turn (see ChatMsg.raw). */
  raw?: unknown[];
}

/** What a call used, as far as it is known. */
export type Used = Pick<ChatResult, 'usage' | 'attempts' | 'model'>;

/** A call under way. Most providers report what it used only at its end. */
interface Open extends Used {
  /** The provider has begun to answer. */
  begun?: boolean;
  /** Characters written since the last report of what was used. */
  written: number;
}

const normStop = (s?: string | null) =>
  !s
    ? undefined
    : s === 'end_turn' || s === 'stop' || s === 'stop_sequence'
      ? 'end'
      : s === 'tool_calls'
        ? 'tool_use'
        : s === 'length' || s === 'max_output_tokens'
          ? 'max_tokens'
          : s === 'content_filter'
            ? 'refusal'
            : s;
export interface Opts {
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  /** "none" offers the tools (so the cached prefix matches) but forbids calling them. */
  toolChoice?: 'auto' | 'none';
  /** How hard the model should think. Unset: the model's default. */
  effort?: Effort;
  /** Short progress notes the model writes between tool calls (Anthropic thinking "updates"). */
  onNote?: (text: string) => void;
  /** Ask for the model's thinking. The request must not vary within a run, so set it also on calls without `onThinking`. */
  showThinking?: boolean;
  /** The thinking, or a summary of it, as it comes in. `begins`: apart from what came before. */
  onThinking?: (text: string, begins: boolean) => void;
  /** The thinking has ended, although nothing else may show for a while: the input of a tool call can take long to write. */
  onThought?: () => void;
  /** The run whose next step this is. A provider may keep what it holds of the conversation until `endCopilot`. */
  run?: string;
  /** False: only the chosen model may answer, whatever the provider's fallback setting says. */
  fallbacks?: false;
  /** The provider began to answer, but the reply was stopped or broke off. What is not reported by then is estimated. */
  onCut?: (used: Used) => void;
}
/** Options as `chat` hands them on. */
export type CallOpts = Opts & { open: Open };

export class ProviderError extends Error {
  constructor(public status: number, public body: string) {
    super(`Model provider returned ${status}: ${body.slice(0, 500)}`);
  }
}

/** How providers say that a request holds more than the model takes. The number, where there is one, is what it takes. */
const TOO_LONG = [
  /maximum (?:context|prompt|input) length (?:is|of) (\d+)/i, // OpenAI, OpenRouter, vLLM, xAI
  /too long: \d+ tokens > (\d+) maximum/i, // Anthropic
  /exceed context limit: [\d +]+> (\d+)/i, // Anthropic, with the reply's tokens counted in
  /exceeds the available context size(?: \((\d+))?/i, // llama.cpp
  /exceeds the maximum number of tokens allowed(?: \((\d+))?/i, // Gemini
  /too large for model with (\d+) maximum context length/i, // Mistral
  /current length is \d+ while limit is (\d+)/i, // Cerebras
  /exceed model maximum \((\d+)\)/i, // Bedrock
  /context_length_exceeded|exceeds the context window|longer than the model's context length|(?:prompt|input) is too long/i,
];

/** Whether the provider refused a request for its length, and how many tokens the model takes if it said so. Some say it in a stream that began well. */
export function tooLong(e: unknown): { limit?: number } | null {
  if (!(e instanceof Error) || (e instanceof ProviderError && (e.status === 429 || e.status >= 500))) return null;
  const text = (e instanceof ProviderError ? e.body : e.message).replace(/(\d),(?=\d{3})/g, '$1');
  for (const re of TOO_LONG) {
    const m = re.exec(text);
    if (m) return m[1] ? { limit: Number(m[1]) } : {};
  }
  return null;
}

/** Why the model declined, in its provider's words. Empty when it did not say. */
export const whyDeclined = ({ refusal }: ChatResult) =>
  [refusal?.category && `category: ${refusal.category}`, refusal?.explanation?.replace(/\.\s*$/, '')].filter(Boolean).join(' — ');

export const IMAGE_TOKENS = 1600; // rough cost of one image

const tokensIn = (chars: number) => Math.ceil(chars / 4);
const atLeast = (u: Tokens, written: number): Tokens => ({ ...u, output: Math.max(u.output, tokensIn(written)) });

/** Rough token estimate: ~4 characters per token, plus a flat cost per image. */
export function estimateTokens(msgs: ChatMsg[]) {
  let chars = 0;
  let images = 0;
  for (const m of msgs) {
    chars += m.content.length;
    for (const t of m.toolCalls || []) chars += t.args.length + t.name.length;
    images += m.images?.length ?? 0;
  }
  return tokensIn(chars) + images * IMAGE_TOKENS;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const base = (p: Provider) => p.baseUrl.trim().replace(/\/+$/, '');
const anthropicBase = (p: Provider) => base(p).replace(/\/v1$/, '');

function authHeaders(p: Provider): Record<string, string> {
  const key = resolveKey(p.apiKey);
  const h: Record<string, string> = p.kind === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {};
  const keyHeader = p.keyHeader?.trim();
  if (key) {
    if (keyHeader) h[keyHeader] = key;
    else if (p.kind === 'anthropic') h['x-api-key'] = key;
    else h.authorization = `Bearer ${key}`;
  }
  return { ...h, ...(p.headers || {}) };
}

async function post(url: string, headers: Record<string, string>, body: unknown, { signal, open }: CallOpts) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
    if (r.ok) {
      open.begun = true;
      return r;
    }
    const text = await r.text().catch(() => '');
    if ((r.status === 429 || r.status >= 500) && attempt < 2) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    throw new ProviderError(r.status, text);
  }
}

async function* sse(r: Response, { open }: CallOpts): AsyncGenerator<any> {
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let first = true;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      let ev: any;
      try {
        ev = JSON.parse(d);
      } catch {
        continue; // keepalives / partial junk
      }
      if (first && (ev?.type === 'error' || ev?.error)) open.begun = false; // an error in place of an answer
      first = false;
      yield ev;
    }
  }
}

const tcId = () => 'call_' + Math.random().toString(36).slice(2, 12);
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// ---------- OpenAI-compatible ----------

/** "<scope> <field>" pairs whose server rejected that optional field, so we stop sending it. */
const rejected = new Set<string>();
/**
 * Chat-completions models that only accept reasoning_effort "none".
 * Their real reasoning lives on /v1/responses; any other value, including omitting the field, is a 400.
 */
const noneEffort = new Set<string>();
/** Says to send the value "none". A rejection of "none" must not match. */
const NEEDS_NONE = /set reasoning_effort to ['"]none['"]/i;
/** "none" is not a legal value, so sending it again cannot succeed. */
const NONE_REJECTED = /does not support ['"]none['"]|unsupported value:\s*'reasoning_effort'/i;
/**
 * Function tools on this model are not available through chat completions.
 * The gateway's own hello-world sample has no tools; an agent has to follow the error and use /v1/responses.
 */
const TOOLS_VIA_RESPONSES = /to use function tools, use \/v1\/responses/i;
const toolResponses = new Set<string>();

function openaiUsage(u: any): ChatResult['usage'] {
  if (!u) return undefined;
  const cached = n(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens);
  return { input: Math.max(0, n(u.prompt_tokens) - cached), output: n(u.completion_tokens), cacheRead: cached, cacheWrite: 0 };
}

const dataUrl = (img: ImageInput) => `data:${img.mediaType};base64,${img.data}`;

function openaiMessages(msgs: ChatMsg[]) {
  // One system message: some local chat templates only honour the first. Stable text stays first,
  // which is what automatic prefix caching (OpenAI, xAI, DeepSeek, …) keys on.
  const system = msgs.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const out: any[] = system ? [{ role: 'system', content: system }] : [];
  let pendingImages: { id: string; images: ImageInput[] }[] = [];
  const flushImages = () => {
    // Tool messages can only carry text, so images follow the tool results as one user message.
    if (!pendingImages.length) return;
    const content: any[] = [];
    for (const p of pendingImages) {
      content.push({ type: 'text', text: `Image output of tool call ${p.id}:` });
      for (const img of p.images) content.push({ type: 'image_url', image_url: { url: dataUrl(img) } });
    }
    out.push({ role: 'user', content });
    pendingImages = [];
  };
  for (const m of msgs) {
    if (m.role === 'system') continue;
    if (m.role !== 'tool') flushImages();
    if (m.role === 'assistant')
      out.push({
        role: 'assistant',
        content: m.content || null,
        ...(m.toolCalls?.length
          ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.args || '{}' } })) }
          : {}),
      });
    else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
      if (m.images?.length) pendingImages.push({ id: m.toolCallId!, images: m.images });
    } else if (m.images?.length)
      out.push({ role: m.role, content: [{ type: 'text', text: m.content }, ...m.images.map((img) => ({ type: 'image_url', image_url: { url: dataUrl(img) } }))] });
    else out.push({ role: m.role, content: m.content });
  }
  flushImages();
  return out;
}

function responsesUsage(u: any): ChatResult['usage'] {
  if (!u) return undefined;
  const cached = n(u.input_tokens_details?.cached_tokens);
  return { input: Math.max(0, n(u.input_tokens) - cached), output: n(u.output_tokens), cacheRead: cached, cacheWrite: 0 };
}

function readResponsesOutput(output: any[], o: Opts, thought: boolean) {
  let content = '';
  let refusal = '';
  const toolCalls: ToolCall[] = [];
  for (const item of output || []) {
    if (item?.type === 'function_call') {
      const args = item.arguments;
      toolCalls.push({
        id: item.call_id || item.id || tcId(),
        name: item.name,
        args: typeof args === 'string' ? args || '{}' : JSON.stringify(args ?? {}),
      });
    } else if (item?.type === 'message') {
      for (const c of item.content || []) {
        if (c.type === 'refusal') refusal += c.refusal || '';
        else if (typeof c.text === 'string') content += c.text;
      }
    } else if (!thought && o.showThinking && item?.type === 'reasoning') {
      const text = (item.summary || []).map((s: any) => s.text).filter(Boolean).join('\n\n').trim();
      if (text) o.onThinking?.(text, true);
    }
  }
  return { content, toolCalls, ...(refusal ? { refusal: { explanation: refusal }, stopReason: 'refusal' as const } : {}) };
}

/** Input items for /v1/responses. Assistant turns with raw output items are replayed as the API returned them. */
function responsesInput(msgs: ChatMsg[]) {
  const instructions = msgs.filter((m) => m.role === 'system' && m.content).map((m) => m.content).join('\n\n');
  const input: any[] = [];
  let pendingImages: { id: string; images: ImageInput[] }[] = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    const content: any[] = [];
    for (const p of pendingImages) {
      content.push({ type: 'input_text', text: `Image output of tool call ${p.id}:` });
      for (const img of p.images) content.push({ type: 'input_image', image_url: dataUrl(img) });
    }
    input.push({ role: 'user', content });
    pendingImages = [];
  };
  for (const m of msgs) {
    if (m.role === 'system') continue;
    if (m.role !== 'tool') flushImages();
    if (m.role === 'assistant') {
      if (m.raw?.length) {
        for (const item of m.raw) input.push(item);
        continue;
      }
      if (m.content) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: m.content }] });
      for (const t of m.toolCalls || []) input.push({ type: 'function_call', call_id: t.id, name: t.name, arguments: t.args || '{}' });
    } else if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content ?? '' });
      if (m.images?.length) pendingImages.push({ id: m.toolCallId!, images: m.images });
    } else if (m.images?.length)
      input.push({ role: 'user', content: [{ type: 'input_text', text: m.content }, ...m.images.map((img) => ({ type: 'input_image', image_url: dataUrl(img) }))] });
    else input.push({ role: 'user', content: m.content });
  }
  flushImages();
  if (!input.length) input.push({ role: 'user', content: '(conversation start)' });
  return { instructions, input };
}

/** Models (by URL and name) that refused to summarise their reasoning. Some want a verified organization for it. */
const noSummary = new Set<string>();

async function openaiResponses(p: Provider, model: string, msgs: ChatMsg[], tools: ToolDef[], o: CallOpts): Promise<ChatResult> {
  const stream = p.stream !== false;
  const { instructions, input } = responsesInput(msgs);
  const body: any = { model, stream, input };
  if (instructions) body.instructions = instructions;
  if (tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
    if (o.toolChoice === 'none') body.tool_choice = 'none';
  }
  // Same effort names as chat completions. Unset stays unset, matching a plain chat.completions call.
  if (o.effort) body.reasoning = { effort: o.effort === 'low' || o.effort === 'medium' || o.effort === 'xhigh' ? o.effort : 'high' };
  const url = `${base(p)}/responses`;
  const summaryScope = `${url} ${model}`;
  if (o.showThinking && !noSummary.has(summaryScope)) body.reasoning = { ...body.reasoning, summary: 'auto' };
  let r: Response;
  for (;;) {
    try {
      r = await post(url, authHeaders(p), body, o);
      break;
    } catch (e) {
      if (!(e instanceof ProviderError) || e.status < 400 || e.status >= 500 || !body.reasoning || !/reasoning/i.test(e.body)) throw e;
      if (body.reasoning.summary && (!body.reasoning.effort || /summar/i.test(e.body))) {
        delete body.reasoning.summary;
        if (!Object.keys(body.reasoning).length) delete body.reasoning;
        noSummary.add(summaryScope);
        console.warn(`${model}: no longer asking for reasoning summaries after: ${e.body.slice(0, 200)}`);
        continue;
      }
      delete body.reasoning;
    }
  }

  const finish = (output: any[], usage: ChatResult['usage'], served: string | undefined, stop: string | undefined, thought: boolean): ChatResult => {
    const parsed = readResponsesOutput(output, o, thought);
    return {
      content: parsed.content,
      toolCalls: parsed.toolCalls,
      raw: output,
      usage,
      model: served,
      stopReason: parsed.stopReason || (stop === 'end' && parsed.toolCalls.length ? 'tool_use' : stop),
      ...(parsed.refusal ? { refusal: parsed.refusal } : {}),
    };
  };

  const stopOf = (response: any, event?: string) => (response.status === 'incomplete' || event === 'response.incomplete' ? normStop(response.incomplete_details?.reason || 'incomplete') : 'end');

  if (!stream) {
    const j: any = await r.json();
    const res = finish(j.output || [], responsesUsage(j.usage), j.model, stopOf(j), false);
    if (res.content) o.onDelta?.(res.content);
    return res;
  }

  let streamed = '';
  let thought = '';
  let usage: ChatResult['usage'];
  let served: string | undefined;
  let stop: string | undefined;
  let output: any[] = [];
  for await (const ev of sse(r, o)) {
    if (/^response\.(output_text|function_call_arguments|reasoning_summary_text)\.delta$/.test(ev.type)) o.open.written += ev.delta?.length ?? 0;
    if (ev.type === 'error' || ev.error) throw new Error(`Model provider error: ${ev.error?.message || ev.message || JSON.stringify(ev.error || ev)}`);
    if (ev.type === 'response.output_text.delta' && ev.delta) {
      streamed += ev.delta;
      o.onDelta?.(ev.delta);
    } else if (ev.type === 'response.reasoning_summary_text.delta' && ev.delta) {
      const part = `${ev.item_id} ${ev.summary_index ?? 0}`;
      const begins = thought.split(' ')[0] !== part.split(' ')[0];
      if (o.showThinking) o.onThinking?.(!begins && thought !== part ? `\n\n${ev.delta}` : ev.delta, begins);
      thought = part;
    } else if (ev.type === 'response.output_item.done' && ev.item) {
      output.push(ev.item);
      if (ev.item.type === 'reasoning') o.onThought?.();
    } else if ((ev.type === 'response.completed' || ev.type === 'response.incomplete') && ev.response) {
      if (ev.response.output) output = ev.response.output;
      usage = responsesUsage(ev.response.usage);
      served = ev.response.model;
      stop = stopOf(ev.response, ev.type);
    }
  }
  const res = finish(output, usage, served, stop, !!thought);
  if (!streamed && res.content) o.onDelta?.(res.content);
  return res;
}

async function openaiChat(p: Provider, model: string, msgs: ChatMsg[], tools: ToolDef[], o: CallOpts): Promise<ChatResult> {
  const stream = p.stream !== false;
  const body: any = { model, stream, messages: openaiMessages(msgs) };
  if (tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', function: t }));
    if (o.toolChoice === 'none') body.tool_choice = 'none';
  }
  const url = `${base(p)}/chat/completions`;
  const effortScope = `${url} ${model}`;
  if (toolResponses.has(effortScope)) return openaiResponses(p, model, msgs, tools, o);
  // OpenAI-style reasoning models take low/medium/high; the higher Claude levels map to high.
  // A model that already told us chat completions only allows "none" stays on that.
  if (noneEffort.has(effortScope)) body.reasoning_effort = 'none';
  else if (o.effort) body.reasoning_effort = o.effort === 'low' || o.effort === 'medium' ? o.effort : 'high';
  if (stream) body.stream_options = { include_usage: true };
  // Older or stricter servers reject these; some models refuse reasoning_effort alongside tools.
  const optional: [field: string, scope: string, error: RegExp][] = [
    ['stream_options', url, /stream_options|include_usage/i],
    ['reasoning_effort', effortScope, /reasoning_effort/i],
  ];
  for (const [field, scope] of optional) if (rejected.has(`${scope} ${field}`)) delete body[field];
  let r: Response;
  let triedNone = false;
  for (;;) {
    try {
      r = await post(url, authHeaders(p), body, o);
      break;
    } catch (e) {
      if (e instanceof ProviderError && e.status >= 400 && e.status < 500 && TOOLS_VIA_RESPONSES.test(e.body)) {
        // Chat completions, as in the gateway sample, cannot host this model's function tools.
        toolResponses.add(effortScope);
        noneEffort.delete(effortScope);
        console.warn(`${model}: function tools are not supported on chat completions; using /v1/responses`);
        return openaiResponses(p, model, msgs, tools, o);
      }
      if (e instanceof ProviderError && e.status >= 400 && e.status < 500 && NONE_REJECTED.test(e.body) && 'reasoning_effort' in body) {
        noneEffort.delete(effortScope);
        rejected.add(`${effortScope} reasoning_effort`);
        delete body.reasoning_effort;
        console.warn(`${model}: reasoning_effort "none" is not supported; omitting it`);
        continue;
      }
      // "set reasoning_effort to 'none'": omitting the field still reasons by default.
      if (e instanceof ProviderError && e.status >= 400 && e.status < 500 && NEEDS_NONE.test(e.body)) {
        if (triedNone) throw e;
        triedNone = true;
        noneEffort.add(effortScope);
        body.reasoning_effort = 'none';
        console.warn(`${model}: chat completions only accepts reasoning_effort "none" (${e.body.slice(0, 160)})`);
        continue;
      }
      const hit = e instanceof ProviderError && e.status >= 400 && e.status < 500 && optional.find(([f, , re]) => f in body && re.test(e.body));
      if (!hit) throw e;
      rejected.add(`${hit[1]} ${hit[0]}`);
      if (hit[0] === 'reasoning_effort') {
        noneEffort.delete(effortScope);
        console.warn(`${model}: not sending reasoning_effort; this chat-completions endpoint rejected it`);
      }
      delete body[hit[0]];
    }
  }

  if (!stream) {
    const j: any = await r.json();
    const m = j.choices?.[0]?.message || {};
    const content = typeof m.content === 'string' ? m.content : '';
    const thinking = thinkingIn(m);
    if (thinking && o.showThinking) o.onThinking?.(thinking, true);
    if (content) o.onDelta?.(content);
    return {
      content,
      toolCalls: (m.tool_calls || []).map((t: any) => ({ id: t.id || tcId(), name: t.function?.name, args: t.function?.arguments || '{}' })),
      usage: openaiUsage(j.usage),
      model: j.model,
      stopReason: m.refusal ? 'refusal' : normStop(j.choices?.[0]?.finish_reason),
      ...(m.refusal || j.choices?.[0]?.finish_reason === 'content_filter' ? { refusal: { explanation: m.refusal || undefined } } : {}),
    };
  }

  let content = '';
  let usage: ChatResult['usage'];
  let served: string | undefined;
  let stop: string | undefined;
  let refusalText = '';
  const calls: ToolCall[] = [];
  for await (const ev of sse(r, o)) {
    if (ev.error) throw new Error(`Model provider error: ${ev.error.message || JSON.stringify(ev.error)}`);
    if (ev.usage) Object.assign(o.open, { usage: (usage = openaiUsage(ev.usage)), written: 0 });
    if (ev.model) o.open.model = served = ev.model;
    if (ev.choices?.[0]?.finish_reason) stop = ev.choices[0].finish_reason;
    const d = ev.choices?.[0]?.delta;
    if (!d) continue;
    if (typeof d.refusal === 'string') refusalText += d.refusal;
    const thinking = thinkingIn(d);
    if (thinking) {
      o.open.written += thinking.length;
      if (o.showThinking) o.onThinking?.(thinking, false);
    }
    if (typeof d.content === 'string' && d.content) {
      content += d.content;
      o.open.written += d.content.length;
      o.onDelta?.(d.content);
    }
    if (d.tool_calls?.length) o.onThought?.();
    for (const t of d.tool_calls || []) {
      const i = t.index ?? calls.length - (t.id ? 0 : 1);
      const c = (calls[i] ??= { id: '', name: '', args: '' });
      if (t.id) c.id = t.id;
      if (t.function?.name) c.name += t.function.name;
      if (t.function?.arguments) c.args += t.function.arguments;
      o.open.written += t.function?.arguments?.length ?? 0;
    }
  }
  const refused = !!refusalText || stop === 'content_filter';
  return {
    content,
    usage,
    model: served,
    stopReason: refused ? 'refusal' : normStop(stop),
    ...(refused ? { refusal: { explanation: refusalText || undefined } } : {}),
    toolCalls: calls.filter(Boolean).map((c) => ({ ...c, id: c.id || tcId(), args: c.args || '{}' })),
  };
}

/** Thinking in a chat completions message or delta. It is no part of that API, so servers differ, and some send it twice. */
const thinkingIn = (m: any): string =>
  [m.reasoning, m.reasoning_content].find((t) => typeof t === 'string' && t) ??
  (Array.isArray(m.reasoning_details) ? m.reasoning_details.map((d: any) => d?.text ?? d?.summary ?? '').join('') : '');

// ---------- Anthropic Messages ----------

const parse = (s: string) => {
  try {
    return JSON.parse(s || '{}');
  } catch {
    return {};
  }
};

/** With server-side fallbacks, top-level usage covers only the attempt that produced the reply; usage.iterations has every attempt. */
function anthropicUsage(u: any): Pick<ChatResult, 'usage' | 'attempts'> {
  if (!u) return {};
  const tokens = (x: any): Tokens => ({ input: n(x?.input_tokens), output: n(x?.output_tokens), cacheRead: n(x?.cache_read_input_tokens), cacheWrite: n(x?.cache_creation_input_tokens) });
  if (!Array.isArray(u.iterations) || !u.iterations.length) return { usage: tokens(u) };
  const attempts: NonNullable<ChatResult['attempts']> = u.iterations.map((x: any) => ({ model: x?.model || undefined, usage: tokens(x) }));
  const sum = (k: keyof Tokens) => attempts.reduce((t, a) => t + a.usage[k], 0);
  return { usage: { input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite') }, attempts };
}

const EPHEMERAL = { type: 'ephemeral' } as const;

/**
 * Optional request features, each behind a beta header that a model or gateway may reject.
 * A feature is switched off for that provider + model when a 400 names it, instead of failing runs.
 *   binding:   replay thinking blocks with prefix_mismatch_behavior "drop_block", so a block whose
 *              earlier context Crew has since edited (memory, clipped outputs, compaction) is dropped
 *              by the API instead of failing the request (enforced on accounts from 2026-08-31).
 *   updates:   thinking display "updates": the short notes Claude writes between tool calls.
 *   summary:   thinking display "summarized": those notes and a summary of the thinking, which look the same.
 *   fallbacks: server-side fallback to another model when Claude declines a request.
 */
type Feature = 'binding' | 'updates' | 'summary' | 'fallbacks';
const FEATURE_ERRORS: Record<Feature, RegExp> = {
  binding: /block_binding|prefix_mismatch|thinking-binding|thinking\.type|adaptive/i,
  updates: /display|thinking-display/i,
  summary: /display/i,
  fallbacks: /fallback/i,
};
const BETAS: Partial<Record<Feature, string>> = {
  binding: 'thinking-binding-controls-2026-08-01',
  updates: 'thinking-display-updates-2026-08-18',
  fallbacks: 'server-side-fallback-2026-07-01',
};
const switchedOff = new Map<string, Set<Feature>>();

/** Models that think by default, so sending adaptive thinking changes nothing but lets us set its options. */
const thinksByDefault = (model: string) => /claude-(opus|sonnet|haiku|fable|mythos)-5/.test(model);
/** Models with server-side fallback targets. */
const hasFallbacks = (model: string) => /claude-(opus-5|fable-5|mythos-5|sonnet-5-[56])/.test(model);
const officialHost = (p: Provider) => {
  try {
    return new URL(p.baseUrl).hostname === 'api.anthropic.com';
  } catch {
    return false;
  }
};

function anthropicFeatures(p: Provider, model: string, o: Opts): Feature[] {
  const f: Feature[] = [];
  if (thinksByDefault(model)) f.push('binding', o.showThinking ? 'summary' : 'updates');
  if ((o.fallbacks ?? p.fallbacks ?? officialHost(p)) && hasFallbacks(model)) f.push('fallbacks');
  return f;
}

const imageBlock = (img: ImageInput) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });

export function anthropicRequest(model: string, maxTokens: number, msgs: ChatMsg[], tools: ToolDef[], o: Opts, stream: boolean, feats: Feature[] = []) {
  // Prompt caching, with explicit breakpoints only (gateways may not support the automatic form):
  //   1. end of the first system block — tools + the stable part of the system prompt
  //   2. end of the last system block — plus memory/summary, which change between runs
  //   3. last block of the conversation — everything so far, read back by the next step
  // Caching is a prefix match, so the harness keeps everything before each breakpoint byte-stable.
  const system = msgs.filter((m) => m.role === 'system' && m.content).map((m) => ({ type: 'text', text: m.content }) as any);
  if (system.length) system[system.length - 1].cache_control = EPHEMERAL;
  if (system.length > 1) system[0].cache_control = EPHEMERAL;

  const out: { role: 'user' | 'assistant'; content: any[] }[] = [];
  const push = (role: 'user' | 'assistant', block: any) => {
    const last = out[out.length - 1];
    if (last?.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of msgs) {
    if (m.role === 'user') {
      push('user', { type: 'text', text: m.content });
      for (const img of m.images || []) push('user', imageBlock(img));
    } else if (m.role === 'tool') {
      const content: any[] = [{ type: 'text', text: m.content || '(empty)' }];
      for (const img of m.images || []) content.push(imageBlock(img));
      push('user', { type: 'tool_result', tool_use_id: m.toolCallId, content });
    } else if (m.role === 'assistant') {
      if (m.raw?.length) {
        // Thinking blocks must go back exactly as received, in their original order.
        for (const b of m.raw) push('assistant', b);
        continue;
      }
      if (m.content) push('assistant', { type: 'text', text: m.content });
      for (const t of m.toolCalls || []) push('assistant', { type: 'tool_use', id: t.id, name: t.name, input: parse(t.args) });
    }
  }
  if (out[0]?.role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation start)' }] });
  const lastMsg = out[out.length - 1];
  lastMsg.content[lastMsg.content.length - 1] = { ...lastMsg.content[lastMsg.content.length - 1], cache_control: EPHEMERAL };

  const body: any = { model, max_tokens: maxTokens, messages: out, stream };
  if (system.length) body.system = system;
  if (tools.length) {
    body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    if (o.toolChoice === 'none') body.tool_choice = { type: 'none' };
  }
  const display = feats.includes('summary') ? 'summarized' : feats.includes('updates') ? 'updates' : undefined;
  if (feats.includes('binding') || display)
    body.thinking = {
      type: 'adaptive',
      ...(display ? { display } : {}),
      ...(feats.includes('binding') ? { block_binding: { prefix_mismatch_behavior: 'drop_block' } } : {}),
    };
  if (o.effort) body.output_config = { effort: o.effort };
  if (feats.includes('fallbacks')) body.fallbacks = 'default';
  return { body, betas: feats.flatMap((f) => BETAS[f] ?? []) };
}

/**
 * After a fallback mid-reply, the blocks before the last `fallback` block came from the model that
 * declined: they are not replayed (except text) and their tool calls are not run.
 */
function splitAtFallback(blocks: any[]) {
  const cut = blocks.findLastIndex((b) => b?.type === 'fallback');
  // Empty text blocks are rejected by the API on replay, so they are the one thing left out.
  const raw = blocks.filter((b, i) => b && (i >= cut || b.type === 'text') && !(b.type === 'text' && !b.text));
  const live = cut >= 0 ? blocks.slice(cut + 1) : blocks;
  const toolCalls: ToolCall[] = live.filter((b) => b?.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: JSON.stringify(b.input ?? {}) }));
  return { raw, toolCalls, fellBack: cut >= 0, fallbackTo: blocks[cut]?.to?.model as string | undefined };
}

async function anthropicOnce(p: Provider, model: string, msgs: ChatMsg[], tools: ToolDef[], o: CallOpts, feats: Feature[]): Promise<ChatResult> {
  const stream = p.stream !== false;
  // Thinking counts toward max_tokens, so leave room for it when streaming (no HTTP timeout risk).
  const { body, betas } = anthropicRequest(model, p.maxTokens || (stream ? 64000 : 16000), msgs, tools, o, stream, feats);
  const headers = authHeaders(p);
  const allBetas = [headers['anthropic-beta'], ...betas].filter(Boolean).join(',');
  if (allBetas) headers['anthropic-beta'] = allBetas;
  const r = await post(`${anthropicBase(p)}/v1/messages`, headers, body, o);

  if (!stream) {
    const j: any = await r.json();
    const blocks: any[] = j.content || [];
    const { raw, toolCalls, fellBack } = splitAtFallback(blocks);
    const content = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (content) o.onDelta?.(content);
    for (const b of blocks) if (b.type === 'thinking' && b.thinking?.trim()) o.showThinking ? o.onThinking?.(b.thinking.trim(), true) : o.onNote?.(b.thinking.trim());
    return {
      content,
      toolCalls,
      raw,
      fellBack,
      ...anthropicUsage(j.usage),
      model: j.model,
      stopReason: normStop(j.stop_reason),
      ...(j.stop_reason === 'refusal' ? { refusal: { category: j.stop_details?.category, explanation: j.stop_details?.explanation } } : {}),
    };
  }

  let content = '';
  let usage: ChatResult['usage'];
  let attempts: ChatResult['attempts'];
  let served: string | undefined;
  let stop: string | undefined;
  let stopDetails: any;
  const blocks: any[] = [];
  const json: Record<number, string> = {};
  for await (const ev of sse(r, o)) {
    if (ev.type === 'error') throw new Error(`Model provider error: ${ev.error?.message || JSON.stringify(ev.error)}`);
    if (ev.type === 'message_start') {
      ({ usage } = anthropicUsage(ev.message?.usage));
      served = ev.message?.model;
      Object.assign(o.open, { usage, model: served });
    } else if (ev.type === 'message_delta') {
      if (ev.delta?.stop_reason) stop = ev.delta.stop_reason;
      stopDetails = ev.delta?.stop_details ?? ev.stop_details ?? stopDetails;
      if (ev.usage) {
        // message_delta carries cumulative counts; some fields may be absent.
        const { usage: d, attempts: all } = anthropicUsage(ev.usage);
        attempts = all;
        usage = all || !d
          ? d
          : { input: usage?.input || d.input, output: d.output, cacheRead: usage?.cacheRead || d.cacheRead, cacheWrite: usage?.cacheWrite || d.cacheWrite };
        Object.assign(o.open, { usage, attempts, written: 0 });
      }
    } else if (ev.type === 'content_block_start' && ev.content_block) {
      const b = { ...ev.content_block };
      blocks[ev.index] = b;
      if (b.type === 'tool_use') json[ev.index] = '';
      if (b.type === 'text' && b.text) {
        content += b.text;
        o.open.written += b.text.length;
        o.onDelta?.(b.text);
      }
    } else if (ev.type === 'content_block_delta') {
      const b = blocks[ev.index];
      const d = ev.delta;
      if (!b || !d) continue;
      o.open.written += (d.text ?? d.partial_json ?? d.thinking ?? '').length;
      if (d.type === 'text_delta') {
        b.text = (b.text ?? '') + d.text;
        content += d.text;
        o.onDelta?.(d.text);
      } else if (d.type === 'input_json_delta') json[ev.index] = (json[ev.index] ?? '') + d.partial_json;
      else if (d.type === 'thinking_delta') {
        if (o.showThinking && d.thinking) o.onThinking?.(d.thinking, !b.thinking);
        b.thinking = (b.thinking ?? '') + d.thinking;
      } else if (d.type === 'signature_delta') b.signature = (b.signature ?? '') + d.signature;
    } else if (ev.type === 'content_block_stop') {
      const b = blocks[ev.index];
      if (b?.type === 'tool_use') b.input = parse(json[ev.index] ?? '');
      if (b?.type === 'thinking') o.onThought?.();
      if (!o.showThinking && b?.type === 'thinking' && b.thinking?.trim()) o.onNote?.(b.thinking.trim());
    }
  }
  // Normally done at content_block_stop; repeated here in case a stream ended without one.
  for (const [i, j] of Object.entries(json)) if (blocks[+i]) blocks[+i].input = parse(j);
  const { raw, toolCalls, fellBack, fallbackTo } = splitAtFallback(blocks);
  return {
    content,
    usage: usage && atLeast(usage, o.open.written), // the stream may have ended without its last report
    attempts,
    raw,
    fellBack,
    toolCalls,
    model: fallbackTo ?? served,
    stopReason: normStop(stop),
    ...(stop === 'refusal' ? { refusal: { category: stopDetails?.category, explanation: stopDetails?.explanation } } : {}),
  };
}

async function anthropicChat(p: Provider, model: string, msgs: ChatMsg[], tools: ToolDef[], o: CallOpts): Promise<ChatResult> {
  const key = `${base(p)}\u0000${model}`;
  const off = switchedOff.get(key) ?? new Set<Feature>();
  switchedOff.set(key, off);
  for (let attempt = 0; ; attempt++) {
    const feats = anthropicFeatures(p, model, o).filter((f) => !off.has(f));
    try {
      return await anthropicOnce(p, model, msgs, tools, o, feats);
    } catch (e) {
      if (!(e instanceof ProviderError) || e.status !== 400 || !feats.length || attempt >= 3) throw e;
      const named = feats.filter((f) => FEATURE_ERRORS[f].test(e.body));
      if (named.length) {
        named.forEach((f) => off.add(f));
        console.warn(`${model}: turning off ${named.join(', ')} after: ${e.body.slice(0, 200)}`);
        continue;
      }
      // A 400 that names none of them: try once without any, and keep them off only if that works.
      const res = await anthropicOnce(p, model, msgs, tools, o, []).catch(() => null);
      if (!res) throw e;
      feats.forEach((f) => off.add(f));
      console.warn(`${model}: turning off ${feats.join(', ')} after: ${e.body.slice(0, 200)}`);
      return res;
    }
  }
}

export async function chat(p: Provider, model: string, msgs: ChatMsg[], tools: ToolDef[], o: Opts = {}): Promise<ChatResult> {
  if (!model) throw new Error('No model selected for this bot.');
  const open: Open = { written: 0 };
  try {
    return await { anthropic: anthropicChat, openai: openaiChat, copilot: copilotChat }[p.kind](p, model, msgs, tools, { ...o, open });
  } catch (e) {
    const { begun, usage, attempts, model: served, written } = open;
    const sent = () => ({ input: estimateTokens(msgs) + tokensIn(JSON.stringify(tools).length), output: 0, cacheRead: 0, cacheWrite: 0 });
    if (begun) o.onCut?.({ usage: atLeast(usage ?? sent(), written), attempts, model: served });
    throw e;
  }
}

export async function listModels(p: Provider): Promise<string[]> {
  if (p.kind === 'copilot') return copilotModels(p);
  const url = p.kind === 'anthropic' ? `${anthropicBase(p)}/v1/models?limit=100` : `${base(p)}/models`;
  const r = await fetch(url, { headers: authHeaders(p), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j: any = await r.json();
  const list = Array.isArray(j) ? j : j.data || j.models || [];
  return list.map((m: any) => m.id || m.name).filter(Boolean);
}
