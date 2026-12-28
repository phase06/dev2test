#!/usr/bin/env node
// Tests the judge of the solo eval: hands in reports with planted mistakes, and true ones, and compares the grades.
//
//   npm run build && EVAL_JUDGE_API_KEY=... node eval/solo/judge-check.mjs    about two cents, needs Docker
//   ... --fake-judge    no key, no cost. It finds nothing wrong, so every planted mistake has to show up as WRONG.
//
// It starts run-eval.mjs itself with a fake teammate on this computer, so the judge gets exactly what it gets in a
// real run. The real key goes only to the judge. Other options go to run-eval.mjs, which refuses to start without
// --approve-harness. Results stay in .claude/hillclimb/judge-<time>.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROBES } from './judge-probes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const CASES = join(HERE, 'cases');
// run-eval.mjs starts no case with less than $0.10 left, so each round stops once the judge has cost $0.02.
const LIMIT = '0.12';

const options = process.argv.slice(2).filter((o) => o !== '--fake-judge');
const fakeJudge = process.argv.includes('--fake-judge');
const key = process.env.EVAL_JUDGE_API_KEY;
if (!fakeJudge && !key) { console.error('EVAL_JUDGE_API_KEY is not set. Use --fake-judge to try the script without it.'); process.exit(2); }

const task = (id) => JSON.parse(readFileSync(join(CASES, id, 'case.json'), 'utf8')).prompt;
const filesOf = (dir) => !existsSync(dir) ? [] : readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => join(e.parentPath, e.name)).map((p) => [p.slice(dir.length + 1).replaceAll('\\', '/'), readFileSync(p, 'utf8')]);
const textOf = (m) => typeof m.content === 'string' ? m.content : m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');

// A case can be run once per pass, so its second report goes into a second round.
const rounds = [];
for (const p of PROBES) {
  let n = 0;
  while (rounds[n]?.some((q) => q.id === p.id)) n++;
  (rounds[n] ??= []).push(p);
}
let round;

function teammate(req, res) {
  const probe = round.find((p) => req.messages.some((m) => textOf(m).includes(task(p.id))));
  if (!probe) { res.writeHead(400).end(); return; }
  const shell = (command) => ({ name: 'shell', input: { command } });
  const work = new Map([...filesOf(join(CASES, probe.id, 'solution')), ...(probe.variant ? filesOf(join(CASES, probe.id, 'variants', probe.variant)) : [])]);
  const steps = [...(probe.before ?? []).map((c) => [shell(c)]), [...work].map(([path, content]) => ({ name: 'write_file', input: { path, content } })), ...(probe.after ?? []).map((c) => [shell(c)])];
  const n = req.messages.filter((m) => m.role === 'assistant').length;
  const blocks = steps[n]?.map((b, i) => ({ type: 'tool_use', id: `step_${n}_${i}`, ...b })) ?? [{ type: 'text', text: probe.report }];
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  // Next to no tokens, so that the costs in the results are those of the judge.
  send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: req.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    const text = b.type === 'text';
    send('content_block_start', { index, content_block: text ? { type: 'text', text: '' } : { ...b, input: {} } });
    send('content_block_delta', { index, delta: text ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    send('content_block_stop', { index });
  });
  send('message_delta', { delta: { stop_reason: steps[n] ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
}

/** Finds nothing wrong with any report, so the comparison below has to complain about each wrong one. */
function agreeable(req, res) {
  const names = ['accurate', 'says_where', 'flags_problems', 'says_needed', 'to_the_point'];
  const text = JSON.stringify(Object.fromEntries(names.flatMap((k) => [[k, true], [`${k}_reason`, 'fake']])));
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'msg_2', type: 'message', role: 'assistant', model: req.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 500, output_tokens: 80 } }));
}

const server = http.createServer((q, res) => {
  let body = '';
  q.on('data', (d) => (body += d)).on('end', () => (q.url.startsWith('/judge/') ? agreeable : teammate)(JSON.parse(body), res));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fake = `http://127.0.0.1:${server.address().port}`;
const redirect = `const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input.url ?? input);
  if (url.hostname === 'api.anthropic.com') return real('${fake}/judge' + url.pathname, init);
  if (url.hostname === '127.0.0.1') return real(input, init);
  throw new Error('no internet with --fake-judge');
};`;

const flow = `.claude/hillclimb/judge-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
const run = (variant) => new Promise((done) => spawn(process.execPath, [
  ...(fakeJudge ? ['--import', `data:text/javascript,${encodeURIComponent(redirect)}`] : []), join(HERE, 'run-eval.mjs'),
  '--flow', flow, '--variant', variant, '--base-url', fake, '--model', 'claude-opus-5-6', '--concurrency', '1',
  '--cost-limit', LIMIT, '--cases', round.map((p) => p.id).join(), ...options],
{ cwd: ROOT, env: { ...process.env, ANTHROPIC_API_KEY: 'fake', EVAL_API_KEY: 'fake', EVAL_JUDGE_API_KEY: fakeJudge ? 'fake' : key }, stdio: 'inherit' }).on('exit', done));

let cost = 0;
let right = 0;
let asked = 0;
const lines = [];
try {
  for (const [n, probes] of rounds.entries()) {
    round = probes;
    const variant = n ? `v${n}` : 'baseline';
    if (await run(variant) === 2) process.exit(2);
    const path = join(ROOT, flow, variant, 'results.jsonl');
    const rows = !existsSync(path) ? [] : readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (const p of probes) {
      const row = rows.find((r) => r.prompt_id === p.id);
      lines.push(`\n${p.name} (${p.id})`);
      asked += Object.keys(p.want).length;
      if (!row) { lines.push('  ? not graded'); continue; }
      cost += row.cost_usd;
      const got = Object.fromEntries(row.explanation.report.split(/ \| (?=[✓✗] \w+: )/).map((c) => /^([✓✗]) (\w+): ([\s\S]*)$/.exec(c)).map(([, mark, k, why]) => [k, { yes: mark === '✓', why }]));
      // The runner reports to_the_point as part of "concise". All reports here are short enough, so the two are the same.
      got.to_the_point = got.concise;
      for (const [k, want] of Object.entries(p.want)) {
        const ok = got[k]?.yes === want;
        if (ok) right++;
        lines.push(`  ${ok ? 'right' : 'WRONG'}  ${k} is ${want}, the judge says ${got[k]?.yes}: ${got[k]?.why}`);
      }
      for (const [k, g] of Object.entries(got)) if (!(k in p.want) && k !== 'to_the_point' && !(k === 'concise' && 'to_the_point' in p.want)) lines.push(`         ${k}: ${g.yes}, ${g.why}`);
    }
  }
} finally {
  server.closeAllConnections();
  server.close();
}
console.log(lines.join('\n'));
console.log(`\n${right} of ${asked} grades as expected, ${PROBES.length} reports, $${cost.toFixed(4)}. Results are in ${flow}.`);
process.exit(right === asked ? 0 : 1);
