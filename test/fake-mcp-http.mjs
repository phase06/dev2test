// MCP servers over HTTP for the tests, one per path. `requests` holds what each was sent.
import http from 'node:http';

const TOOLS = [{ name: 'say', inputSchema: { type: 'object' } }];

export async function startFakeHttp() {
  const requests = [];
  const sessions = new Set();
  let count = 0;
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const d of req.setEncoding('utf8')) data += d;
    const m = data ? JSON.parse(data) : {};
    const path = req.url;
    requests.push({ path, http: req.method, headers: req.headers, method: m.method, m });
    const end = (status, headers = {}, body = '') => res.writeHead(status, headers).end(body);
    if (path === '/auth') return end(401);
    if (path === '/moved') return end(307, { location: '/json' });
    if (path.startsWith('/away?')) return end(307, { location: decodeURIComponent(path.slice(6)) });
    if (path === '/session') {
      if (req.method === 'DELETE') return sessions.delete(req.headers['mcp-session-id']), end(200);
      if (m.method === 'initialize') {
        sessions.add(`s${++count}`);
        res.setHeader('mcp-session-id', `s${count}`);
      } else if (!sessions.has(req.headers['mcp-session-id'])) return end(404);
    }
    if (!m.method || m.id === undefined) return end(202);
    if (path === '/echo') return end(200, { 'content-type': 'application/json' }, JSON.stringify({ id: m.id, error: { code: 1, message: `no access with ${req.headers.authorization}` } }));
    const result = {
      initialize: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
      'tools/list': { tools: TOOLS },
      'tools/call': { content: [{ type: 'text', text: `${path} says ${m.params?.arguments?.text}` }] },
    }[m.method];
    const answer = JSON.stringify({ jsonrpc: '2.0', id: m.id, result }, null, path === '/sse' ? 1 : 0);
    if (path !== '/sse') return end(200, { 'content-type': 'application/json' }, answer);
    // A request of its own with our id first, then the answer over many lines; all in pieces that end anywhere.
    const events = `: hello\r\n\r\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, method: 'ping' })}\r\n\r\nid: 7\r\n${answer.split('\n').map((l) => `data: ${l}\r\n`).join('')}\r\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const bytes = Buffer.from(events);
    for (let i = 0; i < bytes.length; i += 7) {
      res.write(bytes.subarray(i, i + 7));
      await new Promise((r) => setImmediate(r));
    }
    // It stays open, as some servers leave it: the answer must not wait for the end.
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.on('listening', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, sessions, at: (path) => requests.filter((r) => r.path === path), close: () => (server.closeAllConnections(), server.close()) };
}
