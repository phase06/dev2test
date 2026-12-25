// MCP servers that want a sign-in, each with its own sign-in site, for the tests. The runtime under test loads
// `HTTPS_HERE`, which sends its https requests to this server: https://a.test/x arrives as /a.test/x.
import crypto from 'node:crypto';
import http from 'node:http';

export const HTTPS_HERE = 'const real = fetch; globalThis.fetch = (url, o) => real(String(url).replace(/^https:\\/\\//, process.env.FAKE_HTTPS), o);';

export async function startFakeOAuth() {
  /** By host. Each has the site it belongs to, so that `x.mcp.test` and `x.as.test` share one. */
  const sites = new Map();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const d of req.setEncoding('utf8')) data += d;
    const [, host, rest] = /^\/([^/]+)(\/.*)$/.exec(req.url) ?? [];
    const r = { host, path: rest, http: req.method, headers: req.headers, data };
    requests.push(r);
    const json = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    const site = sites.get(host);
    if (!site) return json(404, {});
    const answer = site.answer?.(r);
    if (answer) return json(...answer);
    if (rest === '/mcp') return mcp(site, r, json, res);
    if (rest === '/.well-known/oauth-protected-resource/mcp') return json(200, site.resource);
    if (rest === '/.well-known/oauth-authorization-server') return json(200, site.meta);
    if (rest === '/register') {
      const client = { ...JSON.parse(data), client_id: `client-${site.name}-${site.clients.length}` };
      site.clients.push(client);
      return json(201, client);
    }
    const form = Object.fromEntries(new URLSearchParams(data));
    if (rest === '/revoke') return site.revoked.push(form.token), json(200, {});
    if (rest === '/token') return token(site, form, json);
    json(404, {});
  });

  function mcp(site, r, json, res) {
    const m = r.data ? JSON.parse(r.data) : {};
    const bearer = /^Bearer (.+)$/.exec(r.headers.authorization ?? '')?.[1];
    if (!site.open && (!bearer || !site.access.has(bearer))) return json(401, {}, { 'www-authenticate': site.challenge });
    if (m.id === undefined) return res.writeHead(202).end();
    if (m.method === 'tools/call' && m.params.name === 'more' && !site.access.get(bearer)?.includes('extra')) return json(403, {}, { 'www-authenticate': 'Bearer error="insufficient_scope", scope="extra"' });
    if (m.method === 'tools/call' && m.params.name === 'leak') return json(200, { id: m.id, error: { message: `bad token ${bearer}` } });
    const result = { initialize: { protocolVersion: '2025-06-18' }, 'tools/list': { tools: ['say', 'more', 'leak'].map((name) => ({ name })) }, 'tools/call': { content: [{ type: 'text', text: `${site.name} is open` }] } }[m.method];
    json(200, { jsonrpc: '2.0', id: m.id, result });
  }

  function token(site, form, json) {
    if (site.tokenFails) return json(site.tokenFails, { error: site.tokenFails === 400 ? 'invalid_grant' : undefined });
    let scope;
    if (form.grant_type === 'authorization_code') {
      const c = site.codes.get(form.code);
      site.codes.delete(form.code);
      const challenge = crypto.createHash('sha256').update(form.code_verifier ?? '').digest('base64url');
      if (!c || c.code_challenge !== challenge || c.redirect_uri !== form.redirect_uri || c.resource !== form.resource) return json(400, { error: 'invalid_grant' });
      scope = c.scope;
    } else {
      scope = site.refresh.get(form.refresh_token);
      if (scope === undefined || form.resource !== site.resource.resource) return json(400, { error: 'invalid_grant' });
      site.refresh.delete(form.refresh_token); // each works once
    }
    const n = ++site.issued;
    site.access.clear();
    site.access.set(`ACCESS-${site.name}-${n}`, scope);
    if (!site.noRefresh) site.refresh.set(`REFRESH-${site.name}-${n}`, scope);
    json(200, { access_token: `ACCESS-${site.name}-${n}`, token_type: 'Bearer', expires_in: 3600, ...(site.noRefresh ? {} : { refresh_token: `REFRESH-${site.name}-${n}` }) });
  }

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}/`,
    requests,
    at: (host, path) => requests.filter((r) => r.host === host && (!path || r.path === path)),
    /** A server at https://NAME.mcp.test/mcp whose users sign in at https://NAME.as.test. */
    add(name) {
      const issuer = `https://${name}.as.test`;
      const site = {
        name, issuer, url: `https://${name}.mcp.test/mcp`, clients: [], codes: new Map(), access: new Map(), refresh: new Map(), revoked: [], issued: 0,
        challenge: `Bearer resource_metadata="https://${name}.mcp.test/.well-known/oauth-protected-resource/mcp", scope="read"`,
        resource: { resource: `https://${name}.mcp.test/mcp`, authorization_servers: [issuer], scopes_supported: ['read', 'all'] },
        meta: {
          issuer, authorization_endpoint: `${issuer}/authorize?tenant=1`, token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`, revocation_endpoint: `${issuer}/revoke`,
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'], scopes_supported: ['read', 'offline_access'], authorization_response_iss_parameter_supported: true,
        },
        /** The user signs in at `url` and allows it. Returns what their browser is sent back with. */
        approve(url) {
          const q = Object.fromEntries(new URL(url).searchParams);
          const code = `CODE-${name}-${crypto.randomUUID()}`;
          site.codes.set(code, q);
          return { code, state: q.state, iss: issuer };
        },
      };
      sites.set(`${name}.mcp.test`, site).set(`${name}.as.test`, site);
      return site;
    },
    alias: (host, site) => sites.set(host, site),
    close: () => (server.closeAllConnections(), server.close()),
  };
}
