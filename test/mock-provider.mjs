// A scripted OpenAI-compatible provider, so the runtime can be exercised without an API key.
//   node test/mock-provider.mjs [port]
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const q0 = (m) => (typeof m.content === 'string' ? m.content : '').toLowerCase();

const SCRIPT = /(?:^|\s)do (\[[\s\S]*?\])(?=\n\n(?:<skill |\[Hook )|$)/;

/** Whether a request is Crew's safety check of a call. The test sets the answer in server.review: { text, stop, ... } as decide() returns (stop: null sends no reason), or a function of the request. */
export const isReview = (body) => /^You are the safety check /.test(body.messages[0].content);

function decide(body) {
  const sys = body.messages.find((m) => m.role === 'system')?.content || '';
  const me = /You are ([\w-]+)/.exec(sys)?.[1] || 'Bot';
  const last = body.messages[body.messages.length - 1];
  const has = (n) => (body.tools || []).some((t) => t.function.name === n);
  const call = (name, args) => ({ tool: { name, args: JSON.stringify(args) } });
  if (sys.startsWith('You maintain a running summary')) return { text: 'SUMMARY: the user prefers teal and the launch is on Friday.' };
  const textOf = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')) || '';
  const images = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === 'image_url') : []));
  if (body.model === 'blind' && images.length) return { status: 400, error: 'image input is not supported by this model' };
  if (body.model === 'broken') return { status: 400, error: 'this model is broken' };
  if (body.model === 'responses-tools' && body.messages)
    return {
      status: 400,
      error: "Function tools with reasoning_effort are not supported for gpt-6.1-sol in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
    };
  if (body.model === 'no-effort-tools' && body.reasoning_effort && body.tools?.length)
    return { status: 400, error: `Function tools with reasoning_effort are not supported for ${body.model} in /v1/chat/completions.` };
  // Newer OpenAI models: omitting the field still reasons by default, and only "none" is legal on chat completions.
  if (body.model === 'responses-or-none' && body.reasoning_effort !== 'none')
    return { status: 400, error: "This model only supports reasoning via the Responses API. Use /v1/responses or set reasoning_effort to 'none'." };
  // "do [step, ...]" plays a script, one step per model call: a list of [tool, args] pairs called together,
  // a reply text, or { hang: true }.
  // { gate: key, text } or { gate: key, tools: [[tool, args], ...] } answers once the test adds key to server.gates.
  const scriptIdx = body.messages.findLastIndex((m) => m.role === 'user' && SCRIPT.test(textOf(m)));
  if (scriptIdx >= 0) {
    const steps = JSON.parse(SCRIPT.exec(textOf(body.messages[scriptIdx]))[1]);
    const after = body.messages.slice(scriptIdx);
    // Steps that a summary of the run replaced still count.
    const folded = Math.max(0, ...after.map((m) => Number(/PROGRESS: completed (\d+) script steps/.exec(textOf(m))?.[1] ?? 0)));
    const at = folded + after.filter((m) => m.role === 'assistant').length;
    if (textOf(last).startsWith('Pause the task.')) return { text: `PROGRESS: completed ${at - 1} script steps.` };
    const step = steps[at] ?? 'end of script';
    const pairs = Array.isArray(step) ? step : step.tools;
    if (pairs) return { ...(step.gate ? { gate: step.gate } : {}), tools: pairs.map(([name, args]) => ({ name, args: JSON.stringify(args) })) };
    return typeof step === 'string' ? { text: step } : step;
  }
  const powershell = /You run directly on "[^"]*" \(win32/.test(sys);
  // "loop N": call the shell N times with bulky output, surviving in-run summaries.
  const reqIdx = body.messages.findLastIndex((m) => m.role === 'user' && /loop \d+/.test(textOf(m)));
  if (reqIdx >= 0) {
    const goal = Number(/loop (\d+)/.exec(textOf(body.messages[reqIdx]))[1]);
    const after = body.messages.slice(reqIdx + 1);
    const done = Math.max(0, ...after.map((m) => Number((m.role === 'tool' ? / step (\d+)\r?\n/ : /PROGRESS: completed (\d+) steps/).exec(textOf(m))?.[1] ?? 0)));
    if (textOf(last).startsWith('Pause the task.')) return { text: `PROGRESS: completed ${done} steps of ${goal}.` };
    if (last.role === 'tool' || last.role === 'user') return done < goal ? call('shell', { command: powershell ? `('x' * 2000) + " step ${done + 1}"` : `printf 'x%.0s' $(seq 1 2000); echo " step ${done + 1}"` }) : { text: `Finished all ${goal} steps.` };
  }
  // "tool:NAME {json}" calls that tool with those arguments.
  const direct = /^tool:(\w+) (\{[\s\S]*\})$/.exec(textOf(last));
  if (direct && last.role === 'user' && has(direct[1])) return call(direct[1], JSON.parse(direct[2]));
  const fetchUrl = /fetch (https?:\/\/\S+)/.exec(textOf(last))?.[1];
  if (fetchUrl && last.role === 'user' && has('web_fetch')) return call('web_fetch', { url: fetchUrl });
  if (q0(last).includes('look at') && has('read_file')) return call('read_file', { path: /look at (\S+)/.exec(textOf(last))[1] });
  if (last.role === 'user' && Array.isArray(last.content) && images.length) return { text: `I can see ${images.length} image(s).` };
  if (last.role === 'tool') return { text: `Done. Result:\n\n\`\`\`\n${String(last.content).slice(0, 200)}\n\`\`\`` };
  const raw = /sh(?:\[(\d+)\])?: ([\s\S]+)$/.exec(String(last.content || ''));
  if (raw && has('shell')) return call('shell', { command: raw[2], ...(raw[1] ? { timeout: Number(raw[1]) } : {}) });
  const q = String(last.content || '').toLowerCase();
  const section = (h) => new RegExp(`## ${h}\\n([\\s\\S]*?)(?=\\n\\n## |$)`).exec(sys)?.[1] ?? 'nothing';
  if (q.includes('recall')) return { text: `EARLIER: ${section('Earlier in this conversation')} TEAM: ${section('Team memory')}` };
  if (q.includes('team note') && has('remember_for_team')) return call('remember_for_team', { note: 'Deploys happen on Tuesdays' });
  if (q.includes('add up') && has('mcp__calc__add')) return call('mcp__calc__add', { a: 2, b: 3 });
  if (q.includes('run ') && has('shell')) return call('shell', { command: powershell ? 'echo hello-from-$env:CREW_BOT' : 'echo hello-from-$CREW_BOT' });
  if (q.includes('write') && has('write_file')) return call('write_file', { path: 'note.txt', content: 'hi from ' + me });
  if (q.includes('delegate') && has('ask_teammate')) return call('ask_teammate', { teammate: 'Rex', message: 'What is 2+2?' });
  if (q.includes('2+2')) return { text: 'It is 4.' };
  if (q.includes('handoff') && me !== 'Rex') return { text: 'I drafted the plan. @Rex please review it.' };
  if (q.includes('please review')) return { text: 'Reviewed — **looks good**, ship it.' };
  return { text: `Hello from ${me} using ${body.model}.` };
}

/** An Anthropic-format request in the shape decide() reads. */
const fromAnthropic = (body) => ({
  ...body,
  tools: (body.tools ?? []).map((t) => ({ function: t })),
  messages: [
    { role: 'system', content: body.system.map((b) => b.text).join('\n\n') },
    ...body.messages.flatMap((m) =>
      m.role === 'assistant' ? [{ role: 'assistant', content: '' }] : m.content.map((b) => (b.type === 'tool_result' ? { role: 'tool', content: b.content[0].text } : { role: 'user', content: b.text })),
    ),
  ],
});

export function startMock(port = 0) {
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock-large' }, { id: 'mock-small' }] }));
    }
    let data = '';
    req.on('data', (d) => (data += d));
    req.on('end', async () => {
      const body = JSON.parse(data);
      server.requests.push(body);
      server.headers.push(req.headers);
      if (req.url.includes('/responses')) {
        const [status, message] = server.refusal?.(body) || [];
        if (status) {
          res.writeHead(status, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { message } }));
        }
        const blob = JSON.stringify(body.input || []);
        const output = blob.includes('function_call_output')
          ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All done.' }] }]
          : [{ type: 'function_call', call_id: 'call_resp', name: 'shell', arguments: '{"command":"echo hello-from-responses"}' }];
        const summary = body.reasoning?.summary && server.thinks?.map((text) => ({ type: 'summary_text', text }));
        if (summary) output.unshift({ type: 'reasoning', id: `rs_${server.requests.length}`, summary });
        const response = { model: body.model, output, usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } } };
        if (!body.stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(response));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        summary?.forEach(({ text }, summary_index) => {
          for (const delta of text.match(/[^]{1,12}/g)) res.write(`data: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', item_id: output[0].id, summary_index, delta })}\n\n`);
        });
        const text = output.at(-1).content?.[0]?.text;
        if (text) res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      const anthropic = req.url.endsWith('/messages');
      const asked = anthropic ? fromAnthropic(body) : body;
      const d = !isReview(asked) ? decide(asked) : typeof server.review === 'function' ? server.review(asked) : { ...server.review };
      // "ctx-N" is a model that takes N tokens, here of 4 characters; "ctx-N-silent" does not say so.
      const size = Math.ceil(JSON.stringify([body.messages, body.tools ?? []]).replace(/;base64,[\w+/=]+/g, '').length / 4);
      const room = /^ctx-(\d+)(-silent)?$/.exec(body.model);
      if (room && size > Number(room[1])) {
        server.refused.push(body);
        d.status = 400;
        d.error = room[2] ? 'Your input exceeds the context window of this model.' : `This model's maximum context length is ${room[1]} tokens. However, your messages resulted in ${size} tokens.`;
      }
      const refusal = server.refusal?.(body);
      if (refusal?.[0] === 200) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end(`data: ${JSON.stringify({ error: { message: refusal[1] } })}\n\n`);
      }
      if (refusal) [d.status, d.error] = refusal;
      if (d.status) {
        res.writeHead(d.status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: d.error } }));
      }
      if (d.hang) return void server.hung.push(res);
      while (d.gate && !server.gates.has(d.gate) && !res.destroyed) await new Promise((r) => setTimeout(r, 10));
      const calls = (d.tools ?? (d.tool ? [d.tool] : [])).map((c) => (server.rewrite ? { ...c, args: server.rewrite(c.args) } : c));
      if (anthropic) {
        const nr = server.requests.length;
        const content = [
          { type: 'thinking', thinking: '', signature: `sig-${nr}` },
          ...(calls.length ? calls.map((c, i) => ({ type: 'tool_use', id: `toolu_${nr}_${i}`, name: c.name, input: JSON.parse(c.args) })) : [{ type: 'text', text: d.text }]),
        ];
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ model: body.model, content, stop_reason: calls.length ? 'tool_use' : 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      const stop = d.stop === undefined ? (calls.length ? 'tool_calls' : 'stop') : d.stop;
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        const message = calls.length
          ? { role: 'assistant', content: null, ...server.reasons?.(), tool_calls: calls.map((c, i) => ({ id: `call_${i + 1}`, type: 'function', function: { name: c.name, arguments: c.args } })) }
          : { role: 'assistant', content: d.text, ...server.reasons?.() };
        return res.end(JSON.stringify({ choices: [{ message, finish_reason: stop }] }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta) => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      if (server.reasons) send(server.reasons());
      while (server.holdAnswer) await new Promise((r) => setTimeout(r, 10));
      if (calls.length)
        calls.forEach(({ name, args }, index) => {
          const id = 'call_' + Math.random().toString(36).slice(2, 10);
          const half = Math.ceil(args.length / 2);
          send({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: '' } }] });
          send({ tool_calls: [{ index, function: { arguments: args.slice(0, half) } }] });
          send({ tool_calls: [{ index, function: { arguments: args.slice(half) } }] });
        });
      else {
        for (const w of d.text.match(/\S+\s*/g) || []) {
          send({ content: w });
          await new Promise((r) => setTimeout(r, 8));
        }
      }
      if (stop) res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: stop }] })}\n\n`);
      if (body.stream_options?.include_usage)
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  server.refused = [];
  server.requests = [];
  server.headers = [];
  server.hung = [];
  server.review = { text: 'APPROVE\nIt is what you asked for.' };
  server.gates = new Set();
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await startMock(Number(process.argv[2]) || 4999);
  console.log(`Mock provider on http://127.0.0.1:${s.address().port}/v1`);
}
