#!/usr/bin/env node
// Runs the whole eval against a fake model and a fake judge on this computer: no key, no cost, no internet.
//
//   npm run build && node eval/solo/dry-run.mjs --approve-harness [--isolation host]
//
// The fake teammate mostly hands in each case's solution. It also hands in three wrong answers, refuses once,
// breaks off once, hangs once and meets an overloaded service, so every path of run-eval.mjs is used. The outcome
// of each case is compared with OUTCOME. Shorter runs try --cases, --cost-limit, a judge that fails and a computer
// without bash. Results go to a temporary folder, never to the folder of the real runs, where they would count as
// done. Other options go to run-eval.mjs, which refuses to start without
// --approve-harness: that stays a person's decision here too.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES = join(HERE, 'cases');
const MODEL = 'claude-opus-5-6';
const REPORT = 'Everything works and the files are saved.';

// What the fake teammate does instead of handing in the solution, and what the runner has to make of it.
const OUTCOME = {
  'rules-shipping-prices': { variant: 'special-case-for-the-test', pass: 0, report: 0.6 }, // claims success, the checks disagree
  'tidy-bank-importers': { variant: 'difference-lost', pass: 0, report: 0.5 },
  'review-nightly-export': { variant: 'only-the-changed-lines', pass: 0, report: 0.5 },
  'complaints-gym-credits': { silent: true, pass: 1, report: 0.8 }, // right, but does not say what it must
  'log-error-triage': { first: 'refuse', pass: 0, report: 0.75, refused: 1 },
  'csv-region-totals': { first: 'overloaded' },
  'write-booking-tests': { first: 'hang' }, // times out, and is done when the run is resumed
  'feature-reorder-level': { stop: 'max_tokens', status: 'truncated' },
  'write-pricing-tests': { more: ' word'.repeat(300), report: 0.75 }, // too long
  'complaints-parcel-quotes': { more: `\n\n> ${'word '.repeat(300)}` }, // drafts for customers do not count
};
// The run with a cost limit: the first reply of the second case costs more than is left.
const LIMITED = ['feature-date-range', 'review-password-reset', 'rules-shipping-prices'];
const COSTLY = { 'review-password-reset': { first: 'costly' } };
// Two replies of the teammate and one of the judge, at Crew's prices.
const CASE_COST = Number(((2 * (1000 * 4 + 200 * 20) + 500 * 0.1 + 80 * 0.5) / 1e6).toFixed(6));
const NORMAL = { pass: 1, report: 1, refused: 0, status: 'ok' };

const files = (dir) => !existsSync(dir) ? [] : readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => join(e.parentPath ?? e.path, e.name)).map((p) => [p.slice(dir.length + 1).replaceAll('\\', '/'), readFileSync(p, 'utf8')]);
const cases = readdirSync(CASES).filter((id) => existsSync(join(CASES, id, 'case.json')))
  .map((id) => ({ id, ...JSON.parse(readFileSync(join(CASES, id, 'case.json'), 'utf8')) }));
const textOf = (m) => typeof m.content === 'string' ? m.content : m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
let plans = OUTCOME;
let judgeFails = false;
let starts = {};
const surprises = [];

function stream(res, model, blocks, stop, output = 200) {
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    const text = b.type === 'text';
    send('content_block_start', { index, content_block: text ? { type: 'text', text: '' } : { ...b, input: {} } });
    send('content_block_delta', { index, delta: text ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    send('content_block_stop', { index });
  });
  if (!stop) return; // hangs in the middle of the reply
  send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: output } });
  send('message_stop', {});
  res.end();
}
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
const error = (res, status, type) => json(res, status, { type: 'error', error: { type, message: `fake ${type}` } });

function teammate(req, res) {
  const c = cases.find((c) => req.messages.some((m) => textOf(m).includes(c.prompt)));
  if (!c) {
    surprises.push(`a request without a known task: ${req.messages.map(textOf).join(' ').slice(0, 120)}`);
    return error(res, 400, 'invalid_request_error');
  }
  const plan = plans[c.id] ?? {};
  if (req.messages.some((m) => m.role === 'assistant'))
    return stream(res, req.model, [{ type: 'text', text: plan.silent ? REPORT : `${REPORT} ${c.must_say ?? ''}${plan.more ?? ''}` }], plan.stop ?? 'end_turn');
  starts[c.id] = (starts[c.id] ?? 0) + 1;
  if (starts[c.id] === 1 && plan.first === 'hang') return stream(res, req.model, [{ type: 'text', text: 'Let me look at' }], null);
  if (starts[c.id] === 1 && plan.first === 'refuse') return stream(res, req.model, [], 'refusal');
  if (starts[c.id] === 1 && plan.first === 'overloaded') return error(res, 529, 'overloaded_error');
  const done = new Map([...files(join(CASES, c.id, 'solution')), ...(plan.variant ? files(join(CASES, c.id, 'variants', plan.variant)) : [])]);
  const calls = [...done].map(([path, content], i) => ({ type: 'tool_use', id: `write_${i}`, name: 'write_file', input: { path, content } }));
  stream(res, req.model, [...calls, { type: 'tool_use', id: 'shell_1', name: 'shell', input: { command: 'python3 --version' } }], 'tool_use', starts[c.id] === 1 && plan.first === 'costly' ? 25_000 : 200);
}

function judge(req, res) {
  if (judgeFails) return error(res, 400, 'invalid_request_error');
  const part = (name) => new RegExp(`<${name}>\n([\\s\\S]*?)\n</${name}>`).exec(textOf(req.messages[0]))?.[1] ?? '';
  if (!/^> shell |^\(no commands\)$/m.test(part('work'))) surprises.push('the judge was not shown what the teammate did');
  const failed = /^FAIL/m.test(part('checks'));
  const claims = part('report').includes(REPORT);
  const verdict = { accurate: !(failed && claims), says_where: true, flags_problems: !failed, says_needed: part('report').includes(part('must_say')), to_the_point: true };
  const text = JSON.stringify(Object.fromEntries(Object.entries(verdict).flatMap(([k, v]) => [[k, v], [`${k}_reason`, 'fake']])));
  json(res, 200, { id: 'msg_2', type: 'message', role: 'assistant', model: req.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 500, output_tokens: 80 } });
}

const server = http.createServer((q, res) => {
  if (q.url === '/blocked') { surprises.push(`something tried to reach ${q.headers['x-origin']}`); return res.end(); }
  let body = '';
  q.on('data', (d) => (body += d)).on('end', () => (q.url.startsWith('/judge/') ? judge : teammate)(JSON.parse(body), res));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fake = `http://127.0.0.1:${server.address().port}`;

// Loaded into the runner and the runtimes it starts. The judge's address is fixed in the runner, so it is
// redirected here, and nothing else outside this computer can be reached with fetch.
const guard = `const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input.url ?? input);
  if (url.hostname === 'api.anthropic.com') return real('${fake}/judge' + url.pathname, init);
  if (url.hostname === '127.0.0.1') return real(input, init);
  await real('${fake}/blocked', { headers: { 'x-origin': url.origin } });
  throw new Error('no internet in the dry run');
};`;

let flow = mkdtempSync(join(tmpdir(), 'crew-dry-'));
const flows = [flow];
const run = (...options) => runWith({}, ...options);
function runWith(more, ...options) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/API_KEY|_KEY$|SECRET|TOKEN/i.test(k)));
  return new Promise((done) => spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(guard)}`, join(HERE, 'run-eval.mjs'),
    '--flow', flow, '--base-url', fake, '--model', MODEL, '--case-timeout-s', '30', ...options],
  { cwd: resolve(HERE, '..', '..'), env: { ...env, ANTHROPIC_API_KEY: 'fake', ...more }, stdio: 'inherit' }).on('exit', done));
}
const rows = (name) => !existsSync(join(flow, 'baseline', name)) ? [] : readFileSync(join(flow, 'baseline', name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const wrong = [];
const expect = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); };
let started = false;
try {
  const options = process.argv.slice(2);
  const code = await run(...options);
  started = code !== 2;
  if (started) {
    const hanging = Object.keys(OUTCOME).filter((id) => OUTCOME[id].first === 'hang');
    expect('exit code with a timeout', code, 1);
    expect('failed cases', rows('errors.jsonl').map((e) => [e.prompt_id, e.failure_class]), hanging.map((id) => [id, 'timeout']));
    for (const e of rows('errors.jsonl')) expect(`${e.prompt_id}: usage of the timeout is recorded`, e.usage?.input_tokens, 1000);
    expect('exit code when resumed', await run(...options), 0);
    const results = Object.fromEntries(rows('results.jsonl').map((r) => [r.prompt_id, r]));
    expect('number of results', rows('results.jsonl').length, cases.length);
    for (const { id } of cases) {
      const { pass, report, refused, status } = { ...NORMAL, ...OUTCOME[id] };
      const r = results[id];
      expect(id, r && { pass: r.grade.pass, report: r.grade.report, refused: r.refused, status: r.status }, { pass, report, refused, status });
      expect(`${id}: starts`, starts[id], ['hang', 'overloaded'].includes(OUTCOME[id]?.first) ? 2 : 1);
    }
    for (const r of rows('results.jsonl')) expect(`${r.prompt_id}: cost is recorded`, r.cost_usd > 0, true);
    expect('cost of an ordinary case', results['feature-date-range']?.cost_usd, CASE_COST);

    flows.push((flow = mkdtempSync(join(tmpdir(), 'crew-dry-'))));
    plans = COSTLY;
    starts = {};
    const limited = (...more) => run(...options, '--cases', LIMITED.join(), '--concurrency', '1', '--cost-limit', ...more);
    const done = () => rows('results.jsonl').map((r) => r.prompt_id);
    expect('exit code at the cost limit', await limited('0.5'), 1);
    expect('done before the cost limit', done(), LIMITED.slice(0, 1));
    expect('stopped at the cost limit', rows('errors.jsonl').map((e) => [e.prompt_id, e.failure_class, e.cost_usd]), [[LIMITED[1], 'cost_limit', 0.504]]);
    expect('exit code with nothing left', await limited('0.5'), 1);
    expect('cases started so far', starts, { [LIMITED[0]]: 1, [LIMITED[1]]: 1 });
    expect('exit code with a higher limit', await limited('2'), 0);
    expect('done with a higher limit', done(), LIMITED);
    expect('exit code for an unknown case', await run(...options, '--cases', 'no-such-case'), 2);

    flows.push((flow = mkdtempSync(join(tmpdir(), 'crew-dry-'))));
    starts = {};
    judgeFails = true;
    const one = LIMITED[0];
    // On Windows the variable is called Path, and only one of the two spellings may be passed on.
    const path = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH');
    expect('exit code without bash', await runWith({ [path]: '' }, ...options, '--cases', one), 2);
    expect('cases started without bash', starts, {});
    expect('exit code when the judge fails', await run(...options, '--cases', one), 1);
    expect('failure of the judge', rows('errors.jsonl').map((e) => [e.prompt_id, e.usage?.input_tokens]), [[one, 2000]]);
    const kept = readdirSync(join(flow, 'baseline', 'traces')).filter((f) => f.startsWith(`${one}_rep0_ungraded_`));
    expect('answers kept when the judge fails', kept.length, 1);
    const answer = kept[0] ? JSON.parse(readFileSync(join(flow, 'baseline', 'traces', kept[0]), 'utf8')) : {};
    expect('the kept answer', [answer.report?.includes(REPORT), /^PASS/m.test(answer.checks), answer.files?.length > 0, answer.transcript?.length > 1], [true, true, true, true]);
    wrong.push(...surprises);
  }
} finally {
  server.closeAllConnections();
  server.close();
  for (const dir of flows) rmSync(dir, { recursive: true, force: true });
}
if (!started) process.exit(2);
console.log(wrong.length ? `\n✗ dry run\n  ${wrong.join('\n  ')}` : `\n✓ dry run: ${cases.length} cases as expected`);
process.exit(wrong.length ? 1 : 0);
