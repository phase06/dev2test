// Signing in to the MCP servers of plugins, as the MCP authorization spec of 2026-07-28 describes it: OAuth 2.1 with
// PKCE, where the server says who signs its users in. The user does that in their own browser and Crew gets tokens.
// A sign-in counts for the whole runtime, as the plugin and the permission to run its servers do. Everything a
// server or a sign-in site sends is untrusted: it may only name https addresses, and private ones only when the server
// is at one itself. Nothing it says is quoted in an error but a short code.
import crypto from 'node:crypto';
import { version } from '../../package.json';
import type { SignIn } from './types';
import { db, emit, flush, save } from './store';
import { checkDestination, dispatcherFor } from './reach';

const TIMEOUT = 15000;
const MAX_ANSWER = 1e6; // characters
const PENDING_FOR = 10 * 60000;
const MAX_PENDING = 50;
const EARLY = 60000; // renew an access token this long before it ends

/** A plugin's server at a URL, its variables filled in. */
export interface SignInServer {
  plugin: string;
  name: string;
  url: string;
  /** The URL as the plugin wrote it. */
  raw: string;
  /** What the plugin says to sign in with. `own`: from the user's variables, not from the plugin itself. */
  client?: { id: string; secret?: string; own: boolean };
  scopes?: string[];
}

type Json = Record<string, any>;
type Client = SignIn['client'];
interface Site {
  issuer: string;
  authorize: URL;
  token: string;
  revoke?: string;
  register?: string;
  methods?: string[];
  scopes: string[];
  /** It promises to name itself when it sends the user back. */
  namesItself: boolean;
}
interface Pending {
  server: SignInServer;
  site: Site;
  client: Client;
  resource: string;
  redirect: string;
  verifier: string;
  scope: string;
  until: number;
}
/** By `state`. */
const pending = new Map<string, Pending>();
/** What a server last asked for, by plugin and server, when it refused a request. */
const asked = new Map<string, { scope: string; more: boolean }>();
const keyOf = (plugin: string, server: string) => JSON.stringify([plugin, server]);

const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const texts = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && /^[\x21-\x7e]+$/.test(x)) : []);
const words = (v?: string) => texts((v ?? '').split(/\s+/));
const random = () => crypto.randomBytes(32).toString('base64url');
/** An error code from a sign-in site, when it is one. */
const code = (v: unknown) => (typeof v === 'string' && /^\w{1,64}$/.test(v) ? v : undefined);
/** A parameter of a WWW-Authenticate header. */
const param = (header: string, name: string) => {
  const m = new RegExp(`(?:^|[\\s,])${name}=(?:"([^"]*)"|([^\\s,"]+))`, 'i').exec(header);
  return m?.[1] ?? m?.[2];
};

// ---------- requests ----------

const loopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

/** Parse an address that a server or sign-in site gave. Plain http is for a server on this machine, which may use it itself. */
function address(raw: unknown, server: Pick<SignInServer, 'url'>): URL {
  const url = URL.canParse(String(raw)) ? new URL(String(raw)) : undefined;
  const from = new URL(server.url);
  const local = from.protocol === 'http:' && loopback(from);
  if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:' && loopback(url)))) throw new Error('It gives an address for signing in that is not https.');
  return url;
}

/** Ask an address that came from outside. Redirects are not followed. */
async function ask(raw: unknown, server: Pick<SignInServer, 'url'>, init: RequestInit = {}): Promise<{ status: number; body: Json; challenge: string }> {
  const url = address(raw, server);
  // A server on a public address may not send Crew to a private one.
  const from = { isolation: await checkDestination(server.url, { isolation: 'container' }).then(() => 'container' as const, () => 'host' as const) };
  let answer = '';
  try {
    await checkDestination(url.href, from);
    const r = await fetch(url, { ...init, headers: { accept: 'application/json', ...(init.headers as Record<string, string>) }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT), dispatcher: dispatcherFor(from) } as RequestInit);
    const head = { status: r.status, challenge: r.headers.get('www-authenticate') ?? '' };
    // An event stream may never end, and nothing here needs one.
    if (/event-stream/i.test(r.headers.get('content-type') ?? '')) return void r.body?.cancel().catch(() => {}), { ...head, body: {} };
    const decoder = new TextDecoder();
    if (r.body)
      for await (const piece of r.body as unknown as AsyncIterable<Uint8Array>)
        if ((answer += decoder.decode(piece, { stream: true })).length > MAX_ANSWER) throw new Error('too long');
    let body: unknown;
    try {
      body = JSON.parse(answer);
    } catch {
      /* no JSON: as if it said nothing */
    }
    return { ...head, body: Object(body) as Json };
  } catch {
    throw new Error(`Could not reach ${url.host} to sign in.`);
  }
}

const post = (raw: string, server: Pick<SignInServer, 'url'>, client: Client, fields: Record<string, string>) => {
  const form = new URLSearchParams(fields);
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  const enc = (v: string) => new URLSearchParams([['', v]]).toString().slice(1);
  if (client.method === 'client_secret_basic') headers.authorization = `Basic ${Buffer.from(`${enc(client.id)}:${enc(client.secret ?? '')}`).toString('base64')}`;
  else {
    form.set('client_id', client.id);
    if (client.method === 'client_secret_post') form.set('client_secret', client.secret ?? '');
  }
  return ask(raw, server, { method: 'POST', headers, body: form.toString() });
};

/** The tokens in a token endpoint's answer. */
function tokensIn(body: Json): Pick<SignIn, 'access' | 'refresh' | 'expiresAt'> {
  if (!/^[\x21-\x7e]+$/.test(String(body.access_token ?? '')) || !/^bearer$/i.test(String(body.token_type))) throw new Error('The sign-in site gave no access token that Crew can use.');
  const seconds = Number(body.expires_in);
  return { access: body.access_token, refresh: text(body.refresh_token), expiresAt: seconds > 0 ? Date.now() + seconds * 1000 : undefined };
}

// ---------- signing in ----------

/** Whether `resource` is the server's URL or a part of the site that holds it. */
function covers(resource: string, server: string) {
  if (!URL.canParse(resource)) return false;
  const [r, s] = [new URL(resource), new URL(server)];
  const at = r.pathname.replace(/\/$/, '');
  return r.origin === s.origin && !r.hash && (s.pathname === at || s.pathname.startsWith(`${at}/`));
}

/** What the server says about signing in to it. */
async function resourceOf(server: SignInServer) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'crew', version } } };
  const { status, challenge } = await ask(server.url, server, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(hello) });
  const { origin, pathname } = new URL(server.url);
  const known = `${origin}/.well-known/oauth-protected-resource`;
  const named = param(challenge, 'resource_metadata');
  for (const at of named ? [named] : [...new Set([known + pathname.replace(/\/$/, ''), known])]) {
    const { status, body } = await ask(at, server);
    if (status !== 200 || !texts(body.authorization_servers).length) continue;
    if (!covers(String(body.resource), server.url)) throw new Error('What it says about signing in is for another server.');
    return { resource: String(body.resource), issuer: texts(body.authorization_servers)[0], scopes: words(param(challenge, 'scope')).length ? words(param(challenge, 'scope')) : texts(body.scopes_supported) };
  }
  throw new Error(status === 401 ? 'It does not say where to sign in.' : 'It does not ask you to sign in.');
}

async function siteOf(issuer: string, server: SignInServer): Promise<Site> {
  const { origin, pathname } = address(issuer, server);
  const path = pathname.replace(/\/$/, '');
  const places = [`${origin}/.well-known/oauth-authorization-server${path}`, `${origin}/.well-known/openid-configuration${path}`, ...(path ? [`${origin}${path}/.well-known/openid-configuration`] : [])];
  for (const at of places) {
    const { status, body } = await ask(at, server);
    if (status !== 200 || !body.authorization_endpoint) continue;
    // Otherwise a site could pass itself off as another one.
    if (body.issuer !== issuer) throw new Error('The sign-in site it names calls itself something else.');
    if (!texts(body.code_challenge_methods_supported).includes('S256')) throw new Error('Its sign-in site does not protect the sign-in with PKCE, which Crew requires.');
    return {
      issuer,
      authorize: address(body.authorization_endpoint, server),
      token: address(body.token_endpoint, server).href,
      revoke: text(body.revocation_endpoint),
      register: text(body.registration_endpoint),
      methods: Array.isArray(body.token_endpoint_auth_methods_supported) ? texts(body.token_endpoint_auth_methods_supported) : undefined,
      scopes: texts(body.scopes_supported),
      namesItself: body.authorization_response_iss_parameter_supported === true,
    };
  }
  throw new Error('Its sign-in site does not say how to sign in.');
}

/** Who Crew is at a sign-in site: what the user set up there, or else a registration of its own. */
async function clientAt(site: Site, server: SignInServer, redirect: string, scope: string): Promise<Client> {
  const method = (secret: boolean): Client['method'] => {
    const can = (m: string) => !site.methods || site.methods.includes(m);
    return !secret ? 'none' : can('client_secret_post') && site.methods ? 'client_secret_post' : 'client_secret_basic';
  };
  const given = server.client;
  if (given && (given.own || !site.register)) return { id: given.id, secret: given.secret, method: method(!!given.secret) };
  if (!site.register) throw new Error('Its sign-in site does not let Crew register, so it needs a client ID that the plugin does not ask for.');
  const wanted = method(!!site.methods && !site.methods.includes('none'));
  const { status, body } = await ask(site.register, server, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Crew',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: wanted,
      application_type: loopback(new URL(redirect)) ? 'native' : 'web',
      ...(scope ? { scope } : {}),
    }),
  });
  const id = text(body.client_id);
  if (status >= 300 || !id) throw new Error(`Its sign-in site refused to register Crew${body.error === 'invalid_redirect_uri' ? ` at ${redirect}` : ''} (${code(body.error) ?? `HTTP ${status}`}).`);
  const secret = text(body.client_secret);
  const said = (['none', 'client_secret_post', 'client_secret_basic'] as const).find((m) => m === body.token_endpoint_auth_method);
  return { id, secret, method: said ?? (secret ? method(true) : 'none') };
}

/**
 * Prepare a sign-in. The user finishes it at `url`, which sends their browser back to `at`, the address where they
 * reach this runtime. `site` is where they sign in.
 */
export async function beginSignIn(server: SignInServer, at: string): Promise<{ url: string; site: string; server: string }> {
  const back = URL.canParse(at) ? new URL(at) : undefined;
  if (!back || !(back.protocol === 'https:' || (back.protocol === 'http:' && loopback(back)))) throw new Error('To sign in, open Crew over https, or at localhost through an SSH tunnel.');
  const redirect = `${back.origin}${back.pathname.replace(/\/+$/, '')}/oauth/callback`;
  address(server.url, server);
  const { resource, issuer, scopes } = await resourceOf(server);
  const site = await siteOf(issuer, server);
  const before = asked.get(keyOf(server.plugin, server.name));
  const all = [
    ...(server.scopes ?? scopes),
    ...(before?.more ? [...words(before.scope), ...words(signInOf(server)?.scope)] : []),
    ...(site.scopes.includes('offline_access') ? ['offline_access'] : []), // for a refresh token
  ];
  const scope = [...new Set(all)].join(' ');
  const client = await clientAt(site, server, redirect, scope);

  for (const [state, p] of pending) if (p.until < Date.now() || keyOf(p.server.plugin, p.server.name) === keyOf(server.plugin, server.name)) pending.delete(state);
  if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
  const [state, verifier] = [random(), random()];
  pending.set(state, { server, site, client, resource, redirect, verifier, scope, until: Date.now() + PENDING_FOR });
  const url = new URL(site.authorize);
  const query = {
    response_type: 'code',
    client_id: client.id,
    redirect_uri: redirect,
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource,
    ...(scope ? { scope } : {}),
    ...(scope.split(' ').includes('offline_access') ? { prompt: 'consent' } : {}), // some sites give a refresh token only then
  };
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return { url: url.href, site: url.host, server: new URL(server.url).host };
}

/** The browser came back. `now` looks the server up again: the plugin may have changed or gone since. */
export async function finishSignIn(query: URLSearchParams, now: (plugin: string, name: string) => SignInServer): Promise<SignIn> {
  const state = query.get('state') ?? '';
  const p = pending.get(state);
  pending.delete(state); // it works once
  if (!p || p.until < Date.now()) throw new Error('This sign-in has ended or was already used.');
  const { site, server } = p;
  // Not even the error is to be believed if it comes from another site.
  if (query.has('iss') ? query.get('iss') !== site.issuer : site.namesItself) throw new Error('The answer came from another site than the one you were sent to.');
  if (query.has('error') || !query.get('code')) throw new Error(`The sign-in site refused (${code(query.get('error')) ?? 'no reason given'}).`);
  if (now(server.plugin, server.name).url !== server.url) throw new Error('The server has moved to another address since.');
  const { status, body } = await post(site.token, server, p.client, { grant_type: 'authorization_code', code: query.get('code')!, redirect_uri: p.redirect, code_verifier: p.verifier, resource: p.resource });
  if (status !== 200) throw new Error(`The sign-in site gave no access (${code(body.error) ?? `HTTP ${status}`}).`);
  const done: SignIn = {
    id: random().slice(0, 16), plugin: server.plugin, server: server.name, url: server.url, raw: server.raw, resource: p.resource,
    site: site.authorize.host, token: site.token, ...(site.revoke ? { revoke: site.revoke } : {}), client: p.client, scope: text(body.scope) ?? p.scope, ...tokensIn(body),
  };
  if (now(server.plugin, server.name).url !== server.url) throw new Error('The server has moved to another address since.');
  drop(db.signIns.filter((s) => keyOf(s.plugin, s.server) === keyOf(server.plugin, server.name)));
  asked.delete(keyOf(server.plugin, server.name));
  db.signIns.push(done);
  keep();
  return done;
}

// ---------- signed in ----------

/** Written at once: a site may accept each refresh token only once. */
const keep = () => (save('signIns'), flush());

/** Forget sign-ins, and tell their sites, which may not care. */
function drop(gone: SignIn[]) {
  if (!gone.length) return;
  db.signIns = db.signIns.filter((s) => !gone.includes(s));
  keep();
  for (const s of gone) if (s.revoke) void post(s.revoke, s, s.client, { token: s.refresh ?? s.access }).catch(() => {});
}

const signInOf = (s: { plugin: string; name: string; url: string }) => db.signIns.find((x) => x.plugin === s.plugin && x.server === s.name && x.url === s.url);

export function signOut(plugin: string, server?: string) {
  drop(db.signIns.filter((s) => s.plugin === plugin && (server === undefined || s.server === server)));
  for (const [state, p] of pending) if (p.server.plugin === plugin && (server === undefined || p.server.name === server)) pending.delete(state);
}

/** A plugin's files changed: a sign-in does not carry over to a server that is gone or at another address. */
export const keepSignIns = (plugin: string, servers: { name: string; url?: string }[]) =>
  drop(db.signIns.filter((s) => s.plugin === plugin && !servers.some((x) => x.name === s.server && x.url === s.raw)));

/** 'again': it wants to be allowed more than it was. */
export const signInState = (s: { plugin: string; name: string; url: string }): 'in' | 'again' | 'out' =>
  !signInOf(s) ? 'out' : asked.get(keyOf(s.plugin, s.name))?.more ? 'again' : 'in';

const renewals = new Map<string, Promise<void>>();
/** Get a new access token. Requests that need one at the same time share it. */
function renew(s: SignIn): Promise<void> {
  const running = renewals.get(s.id);
  if (running) return running;
  const renewal = (async () => {
    const { status, body } = await post(s.token, s, s.client, { grant_type: 'refresh_token', refresh_token: s.refresh!, resource: s.resource });
    if (!db.signIns.includes(s)) return; // signed out meanwhile
    if (status === 200) {
      const { access, refresh = s.refresh, expiresAt } = tokensIn(body);
      Object.assign(s, { access, refresh, expiresAt });
      return keep();
    }
    if (status !== 400 && status !== 401) throw new Error(`Could not renew its sign-in (HTTP ${status}).`);
    drop([s]);
    emit({ type: 'changed', what: 'plugins' });
  })().finally(() => renewals.delete(s.id));
  renewals.set(s.id, renewal);
  return renewal;
}

/** How requests to one server show that the user signed in. */
export interface Auth {
  /** Changes when the user signs in or out. */
  id?: string;
  /** The access token to send, if there is one. `refused` is one that the server just did not take. */
  token: (refused?: string) => Promise<string | undefined>;
  /** The server refused a request. Returns what to tell the user. */
  refused: (status: 401 | 403, challenge: string) => string | undefined;
  /** Takes the tokens out of a text. */
  clean: (text: string) => string;
}

export function authFor(server: { plugin: string; name: string; url: string }): Auth {
  const sent = new Set<string>();
  return {
    id: signInOf(server)?.id,
    token: async (refused) => {
      const s = signInOf(server);
      if (!s) return undefined;
      if (refused !== undefined && refused === s.access) {
        if (s.refresh) await renew(s);
        else {
          drop([s]);
          emit({ type: 'changed', what: 'plugins' });
        }
      } else if (s.refresh && s.expiresAt && s.expiresAt < Date.now() + EARLY) await renew(s).catch((e) => s.expiresAt! < Date.now() && Promise.reject(e));
      const token = signInOf(server)?.access;
      if (token) sent.add(token);
      return token;
    },
    refused: (status, challenge) => {
      const short = param(challenge, 'error') === 'insufficient_scope';
      if (status === 403 && !short) return undefined;
      const more = short && !!signInOf(server);
      asked.set(keyOf(server.plugin, server.name), { scope: param(challenge, 'scope') ?? '', more });
      emit({ type: 'changed', what: 'plugins' });
      return more ? 'It needs you to sign in again and allow it more, in Settings → Plugins.' : 'It needs you to sign in, in Settings → Plugins.';
    },
    clean: (text) => [...sent].reduce((t, token) => t.replaceAll(token, '<token>'), text),
  };
}
