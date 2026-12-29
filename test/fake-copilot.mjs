#!/usr/bin/env node
// Stands in for GitHub Copilot CLI 1.0.129 as Crew uses it: ACP on stdin and stdout, tools from an MCP server, the
// model from COPILOT_PROVIDER_BASE_URL, and a log of what each model call used. The tests in copilot.test.mjs also run
// against the real one: CREW_TEST_COPILOT=/path/to/copilot node --test test/copilot.test.mjs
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
    if (!server) say('agent_message_chunk', 'Info: Unknown tool name in the tool allowlist: "crew"');
    for (;;) {
      const r = await fetch(`${env.COPILOT_PROVIDER_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.COPILOT_PROVIDER_API_KEY}` },
        body: JSON.stringify({ model: env.COPILOT_MODEL, messages, reasoning_effort: effort, tools: tools.map((t) => ({ type: 'function', function: { name: `crew-${t.name}`, description: t.description, parameters: t.inputSchema } })) }),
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
      setTimeout(() => fs.existsSync(log) && fs.appendFileSync(log, `${JSON.stringify({ type: 'session.usage_record', data: { usage } })}\n`), 100);
      if (m.reasoning_content) say('agent_thought_chunk', m.reasoning_content, crypto.randomUUID());
      const id = crypto.randomUUID();
      for (const word of m.content?.match(/\S+\s*/g) ?? []) say('agent_message_chunk', word, id);
      if (!m.tool_calls?.length) return { stopReason: 'end_turn', usage: total };
      messages.push(m);
      const results = await Promise.all(
        m.tool_calls.map(async (c) => {
          const tool = tools.find((t) => `crew-${t.name}` === c.function.name);
          if (!tool) return [{ type: 'text', text: `Tool '${c.function.name}' does not exist.` }];
          return (await mcp('tools/call', { name: tool.name, arguments: JSON.parse(c.function.arguments), _meta: { progressToken: 1, 'com.github.copilot/toolCallId': c.id } })).content;
        }),
      );
      results.forEach((list, i) => messages.push({ role: 'tool', tool_call_id: m.tool_calls[i].id, content: list.filter((b) => b.type === 'text').map((b) => b.text).join('\n') }));
      const images = results.flat().filter((b) => b.type === 'image');
      if (images.length) messages.push({ role: 'user', content: images.map((b) => ({ type: 'image_url', image_url: { url: `data:${b.mimeType};base64,${b.data}` } })) });
    }
  },
};

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  try {
    send({ id, result: await handlers[method](params) });
  } catch (e) {
    send({ id, error: { code: -32000, message: e.message } });
  }
}).on('close', () => process.exit(0));
