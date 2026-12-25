// Tiny stdio MCP server used by the tests. It has one tool, `add`, or those of a JSON file given as its first argument:
// { tools: [name], page: tools per page, log: file, greet: ms before it answers initialize, broken: text for stderr, pad: more of it, child: file }.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const o = process.argv[2]?.endsWith('.json') ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) : {};
const names = o.tools ?? ['add'];
const log = (event, more = {}) => o.log && fs.appendFileSync(o.log, JSON.stringify({ event, pid: process.pid, bot: process.env.CREW_BOT, ...more }) + '\n');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const inputSchema = { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } };
const got = []; // answers to this server's own requests

log('start');
setTimeout(() => process.exit(), 120000).unref(); // when a test failed to stop it
if (o.child) {
  // Both keep writing to a file, so that a test can see whether they are alive.
  const beat = "const fs = require('fs'); setInterval(() => fs.writeFileSync(process.argv[1], ''), 40); setTimeout(() => process.exit(), 60000)";
  spawn(process.execPath, ['-e', beat, o.child + '.child'], { stdio: 'ignore' });
  setInterval(() => fs.writeFileSync(o.child, ''), 40);
}
if (o.broken) {
  console.error(`${o.broken} ${process.env.TOKEN ?? ''} ${'z'.repeat(o.pad ?? 0)}`);
  process.exit(3);
}

const TOOLS = {
  add: ({ a, b }) => String(a + b),
  where: () => JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(3), env: process.env, pid: process.pid }),
  crash: () => process.exit(3),
  hang: () => new Promise(() => {}),
  huge: () => 'x'.repeat(21e6),
  // Two requests of its own, with the id of the call it is still working on.
  clash: async (_, id) => {
    send({ id, method: 'ping' });
    send({ id, method: 'roots/list' });
    while (got.length < 2) await new Promise((r) => setTimeout(r, 5));
    return JSON.stringify(got.map((m) => m.result ?? m.error.code));
  },
};
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params, ...rest } = JSON.parse(line);
  if (!method) return got.push(rest);
  log(method, { params });
  if (method === 'initialize') {
    if (o.greet) await new Promise((r) => setTimeout(r, o.greet));
    send({ id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
  } else if (method === 'tools/list') {
    const from = Number(params.cursor ?? 0);
    const to = from + (o.page ?? names.length);
    send({ id, result: { tools: names.slice(from, to).map((name) => ({ name, description: name === 'add' ? 'Add two numbers' : o.describe, inputSchema })), ...(to < names.length ? { nextCursor: String(to) } : {}) } });
  } else if (method === 'tools/call') send({ id, result: { content: [{ type: 'text', text: await (TOOLS[params.name] ?? (() => `this is ${params.name}`))(params.arguments, id) }] } });
});
