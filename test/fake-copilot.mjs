#!/usr/bin/env node
// Stands in for GitHub Copilot CLI 1.0.129 as Crew uses it: ACP on stdin and stdout, tools from an MCP server, the
// model from COPILOT_PROVIDER_BASE_URL, a log of what each model call used, and, as far as --available-tools has them, some
// tools of its own, for which it asks the hooks in COPILOT_HOME and then the client. The tests in copilot.test.mjs also run
// against the real one: CREW_TEST_COPILOT=/path/to/copilot node --test test/copilot.test.mjs
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const { env } = process;
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const signedIn = () => {
  if (env.COPILOT_PROVIDER_BASE_URL) return true;
  if (env.COPILOT_GITHUB_TOKEN) return env.COPILOT_GITHUB_TOKEN === 'github_pat_good';
  try {
    return !!JSON.parse(fs.readFileSync(path.join(env.COPILOT_HOME, 'config.json'), 'utf8')).copilotTokens;
  } catch {
    return false;
  }
};
const allowed = (process.argv.find((a) => a.startsWith('--available-tools='))?.split('=')[1] ?? '').split(',');
const SHELL = process.platform === 'win32' ? 'powershell' : 'bash';
const own = [SHELL, `read_${SHELL}`, 'view', 'create', 'edit', 'apply_patch', 'rg', 'glob', 'sql'].filter((t) => allowed.includes(t));
const running = new Set();
const answers = new Map();
let nextId = 1;
const ask = (method, params) => new Promise((resolve) => (answers.set(nextId, resolve), send({ id: nextId++, method, params })));

/** What the hooks say; a hook that fails denies the call. */
async function hook(event, data) {
  let hooks = {};
  try {
    ({ hooks } = JSON.parse(fs.readFileSync(path.join(env.COPILOT_HOME, 'hooks', 'crew.json'), 'utf8')));
  } catch {
    /* none */
  }
  if (env.FAKE_COPILOT_SKIPS_HOOKS && fs.existsSync(env.FAKE_COPILOT_SKIPS_HOOKS)) return {};
  let all = {};
  for (const h of hooks[event] ?? []) {
    const r = await fetch(h.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: session, cwd: process.cwd(), ...data }) }).catch(() => undefined);
    all = r?.ok ? { ...all, ...(await r.json()) } : { permissionDecision: 'deny', permissionDecisionReason: 'hook errored' };
  }
  return all;
}

/** Carry out one of its own tools: the text of the result, or an error. */
async function use(id, name, args) {
  const permit = async (kind, rawInput) => {
    const { outcome } = await ask('session/request_permission', { sessionId: session, toolCall: { toolCallId: id, kind, rawInput }, options: ['allow_once', 'reject_once'].map((k) => ({ optionId: k, kind: k })) });
    if (outcome.optionId !== 'allow_once') throw new Error('The user rejected this tool call.');
  };
  const outside = (p) => path.relative(process.cwd(), p).startsWith('..');
  if (name === SHELL) {
    if (env.COPILOT_ALLOW_PROCESS_SPAWN === '0') return '<error: Process launching is disabled>';
    await permit('execute', { command: args.command, commands: [] });
    const { COPILOT_PROVIDER_API_KEY: _, COPILOT_GITHUB_TOKEN: __, ...rest } = env;
    const child = SHELL === 'bash' ? spawn('bash', ['-c', args.command], { env: rest, detached: true }) : spawn('powershell.exe', ['-NoProfile', '-Command', args.command], { env: rest });
    running.add(child);
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (out += d));
    const code = new Promise((r) => child.on('close', (c) => (running.delete(child), r(c))));
    return args.mode === 'async' ? '<command started in background with shellId: 0>' : `${await code.then((c) => `${out}<shellId: 0 completed with exit code ${c}>`)}`;
  }
  if (name === 'view') {
    if (outside(args.path)) await permit('read', { path: args.path });
    if (!fs.existsSync(args.path)) throw new Error('Path does not exist');
    return fs.statSync(args.path).isDirectory() ? fs.readdirSync(args.path).join('\n') : fs.readFileSync(args.path, 'utf8');
  }
  if (name === 'rg' || name === 'glob') {
    const files = [args.paths].flat().flatMap((d) => (fs.statSync(d).isFile() ? [d] : fs.readdirSync(d).map((f) => path.join(d, f)))).filter((f) => fs.statSync(f).isFile());
    return files.filter((f) => name === 'glob' || new RegExp(args.pattern).test(fs.readFileSync(f, 'utf8'))).join('\n') || 'No matches found.';
  }
  if (name === 'sql') return '1 row(s) returned';
  if (name.startsWith('read_')) return '(nothing new)';
  const files = name === 'apply_patch' ? args.split(/^\*\*\* Add File: /m).slice(1).map((t) => [t.split('\n')[0], t.split('\n').filter((l) => l.startsWith('+')).map((l) => `${l.slice(1)}\n`).join('')])
    : [[args.path, name === 'create' ? args.file_text : fs.readFileSync(args.path, 'utf8').replace(args.old_str, () => args.new_str)]];
  for (const [fileName] of files) await permit('edit', { fileName });
  for (const [f, text] of files) fs.writeFileSync(f, text);
  return `Changed ${files.length} file(s)`;
}

let tools = [];
let server;
let session;
let effort = 'medium';

async function mcp(method, params) {
  const r = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }) });
  const text = await r.text();
  if (!r.headers.get('content-type').includes('event-stream')) return JSON.parse(text).result;
  return JSON.parse(text.split('\n').filter((l) => l.startsWith('data: ')).at(-1).slice(6)).result;
}

const handlers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } } }),
  async 'session/new'({ mcpServers }) {
    if (!signedIn()) throw new Error('Authentication required');
    session = crypto.randomUUID();
    [server] = mcpServers;
    if (server) {
      await mcp('initialize', { protocolVersion: '2025-06-18' });
      tools = (await mcp('tools/list', {})).tools;
    }
    const models = env.COPILOT_PROVIDER_BASE_URL ? [env.COPILOT_MODEL] : ['auto', 'gpt-5.5', 'claude-sonnet-5.6'];
    return { sessionId: session, models: { availableModels: models.map((modelId) => ({ modelId })) }, configOptions: [{ id: 'reasoning_effort', options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value })) }] };
  },
  'session/set_config_option'({ value }) {
    effort = value;
    return {};
  },
  async 'session/prompt'({ prompt }) {
    const update = (u) => send({ method: 'session/update', params: { sessionId: session, update: u } });
    const say = (sessionUpdate, text, messageId) => update({ sessionUpdate, content: { type: 'text', text }, ...(messageId ? { messageId } : {}) });
    const total = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 };
    const content = prompt.map((b) => (b.type === 'text' ? b : { type: 'image_url', image_url: { url: `data:${b.mimeType};base64,${b.data}` } }));
    const messages = [{ role: 'system', content: 'You are GitHub Copilot.' }, { role: 'user', content }];
    const log = path.join(env.COPILOT_HOME, 'session-state', session, 'events.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, `${JSON.stringify({ type: 'user.message', data: { content: prompt } })}\n`);
    const event = (type, data) => fs.existsSync(log) && fs.appendFileSync(log, `${JSON.stringify({ type, data })}\n`);
    if (!server) say('agent_message_chunk', 'Info: Unknown tool name in the tool allowlist: "crew"');
    for (;;) {
      const r = await fetch(`${env.COPILOT_PROVIDER_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.COPILOT_PROVIDER_API_KEY}` },
        body: JSON.stringify({ model: env.COPILOT_MODEL, messages, reasoning_effort: effort, tools: [...own.map((name) => ({ type: 'function', function: { name, parameters: {} } })), ...tools.map((t) => ({ type: 'function', function: { name: `crew-${t.name}`, description: t.description, parameters: t.inputSchema } }))] }),
      });
      if (!r.ok) {
        say('agent_message_chunk', `Error: Failed to get response from the AI model; retried 5 times (total retry wait time: 5.00 seconds) Last error: ${r.status} ${(await r.json()).error.message}`);
        return { stopReason: 'end_turn' };
      }
      const { choices, usage: u, model } = await r.json();
      const m = choices[0].message;
      const usage = { model, inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens, cacheReadTokens: u.prompt_tokens_details.cached_tokens, cacheWriteTokens: 0 };
      total.inputTokens += usage.inputTokens;
      total.outputTokens += usage.outputTokens;
      total.cachedReadTokens += usage.cacheReadTokens;
      setTimeout(() => {
        event('session.usage_record', { usage });
        event('assistant.message', { toolRequests: m.tool_calls ?? [] });
        event('assistant.turn_end', {});
      }, 100);
      if (m.reasoning_content) say('agent_thought_chunk', m.reasoning_content, crypto.randomUUID());
      const id = crypto.randomUUID();
      for (const word of m.content?.match(/\S+\s*/g) ?? []) say('agent_message_chunk', word, id);
      if (!m.tool_calls?.length) {
        while (running.size) await new Promise((r) => setTimeout(r, 50));
        return { stopReason: 'end_turn', usage: total };
      }
      messages.push(m);
      const text = (s) => [{ type: 'text', text: s }];
      const calls = m.tool_calls.map((c) => ({ id: c.id, name: (c.function ?? c.custom).name, args: c.custom ? c.custom.input : JSON.parse(c.function.arguments) }));
      const known = (c) => own.includes(c.name) || tools.some((t) => `crew-${t.name}` === c.name);
      const verdicts = await Promise.all(calls.map((c) => (known(c) ? hook('preToolUse', { toolCallId: c.id, toolName: c.name, toolArgs: c.args }) : {})));
      let turn = Promise.resolve();
      const results = await Promise.all(
        calls.map(async (c, i) => {
          if (!known(c)) return text(`Tool '${c.name}' does not exist.`);
          if (verdicts[i].permissionDecision === 'deny') return text(`Denied by preToolUse hook: ${verdicts[i].permissionDecisionReason}`);
          if (own.includes(c.name)) {
            const about = { toolCallId: c.id, toolName: c.name, toolArgs: verdicts[i].modifiedArgs ?? c.args };
            let result, error;
            try {
              result = await use(c.id, c.name, about.toolArgs);
            } catch (e) {
              error = e.message;
            }
            const before = turn;
            let next;
            turn = new Promise((r) => (next = r));
            await before;
            const said = error ? await hook('postToolUseFailure', { ...about, error }) : await hook('postToolUse', { ...about, toolResult: { resultType: 'success', textResultForLlm: result } });
            next();
            update({ sessionUpdate: 'tool_call_update', toolCallId: c.id, status: error ? 'failed' : 'completed' });
            return text(error ?? said.modifiedResult?.textResultForLlm ?? result);
          }
          const tool = tools.find((t) => `crew-${t.name}` === c.name);
          return (await mcp('tools/call', { name: tool.name, arguments: c.args, _meta: { progressToken: 1, 'com.github.copilot/toolCallId': c.id } })).content;
        }),
      );
      results.forEach((list, i) => messages.push({ role: 'tool', tool_call_id: m.tool_calls[i].id, content: list.filter((b) => b.type === 'text').map((b) => b.text).join('\n') }));
      const images = results.flat().filter((b) => b.type === 'image');
      if (images.length) messages.push({ role: 'user', content: images.map((b) => ({ type: 'image_url', image_url: { url: `data:${b.mimeType};base64,${b.data}` } })) });
    }
  },
};

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) return answers.get(id)?.(result);
  try {
    send({ id, result: await handlers[method](params) });
  } catch (e) {
    send({ id, error: { code: -32000, message: e.message } });
  }
}).on('close', () => {
  for (const child of running) child.kill();
  process.exit(0);
});
