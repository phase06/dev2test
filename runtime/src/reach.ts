import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { Agent } from 'undici';
import { envProxyFor, usingEnvProxy } from './proxy';
import type { Bot } from './types';

/**
 * Where web_fetch and the browser may go. Both run in the runtime process on the host, outside any
 * container, so for a container teammate they may only reach public addresses: this machine and the
 * networks it sits on are what the container keeps the teammate away from. Host teammates already
 * reach those through their shell, and preview their own dev servers on localhost.
 */
const PRIVATE_RANGES: [network: string, prefix: number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including cloud metadata at 169.254.169.254
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
];
const privateNets = new net.BlockList();
for (const [network, prefix] of PRIVATE_RANGES) privateNets.addSubnet(network, prefix, net.isIPv6(network) ? 'ipv6' : 'ipv4');
// BlockList also matches IPv4-mapped IPv6 addresses (::ffff:127.0.0.1) against the IPv4 ranges.
const isPrivate = (ip: string) => privateNets.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
const bare = (hostname: string) => hostname.replace(/^\[(.*)\]$/, '$1');

export class Blocked extends Error {}
export const privateRefusal = (target: string) =>
  new Blocked(`Blocked: ${target} points at this machine or a private network, which container teammates can't reach.`);

export const publicOnly = (bot: Pick<Bot, 'isolation'>) => bot.isolation === 'container';

/** Parse a URL for web_fetch or the browser; local files and other non-web schemes are refused for every teammate. */
export function webUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Not a valid URL: ${raw}`);
  }
  if (['http:', 'https:', 'data:'].includes(url.protocol) || url.href === 'about:blank') return url;
  throw new Blocked(`Blocked: ${raw} is not a web address. Only http(s) URLs can be opened; use read_file for files in your workspace.`);
}

/** Parse `raw` and, for a container teammate, refuse it when its host is or resolves to a private address. */
export async function checkDestination(raw: string, bot: Pick<Bot, 'isolation'>): Promise<URL> {
  const url = webUrl(raw);
  if (!publicOnly(bot) || !url.protocol.startsWith('http')) return url;
  const host = bare(url.hostname);
  // An unresolvable name passes: a direct connection fails on the same lookup, and a proxy resolves it on its side.
  const addresses = net.isIP(host) ? [host] : await dns.promises.lookup(host, { all: true }).then((a) => a.map((x) => x.address), () => []);
  if (addresses.some(isPrivate)) throw privateRefusal(url.href);
  return url;
}

/**
 * A socket `lookup` that refuses private addresses, so the address checked is the address dialled and
 * a name cannot be rebound to a private address between checkDestination and the connection.
 * Node skips `lookup` for IP literals; check those before connecting.
 */
export const publicLookup: net.LookupFunction = (hostname, options, callback) =>
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '');
    if (addresses.some((a) => isPrivate(a.address))) return callback(privateRefusal(hostname), '');
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });

const publicAgent = new Agent({ connect: { lookup: publicLookup } });
/**
 * What the runtime's own requests for a teammate connect through: for a container teammate, a name is checked on
 * the addresses actually dialled. Behind an env proxy the proxy resolves and connects, so a name could still be
 * rebound after checkDestination.
 */
export const dispatcherFor = (bot: Pick<Bot, 'isolation'>) => (publicOnly(bot) && !usingEnvProxy ? publicAgent : undefined);

/**
 * An HTTP proxy that connects to public addresses only, for a container teammate's browser. Every
 * request the browser makes goes through it (pages, subresources, scripts' requests, each redirect
 * hop, WebSockets). It resolves names itself, so a page cannot route around the check. Chromium
 * would otherwise use http_proxy / https_proxy, so those stay the next hop when set; no_proxy is not
 * applied, since the private hosts it usually lists are out of reach here anyway. Through such a
 * proxy the proxy resolves the name too, so it could still be rebound after the check.
 */
export async function startPublicProxy(onBlocked: (target: string) => void): Promise<http.Server> {
  const container = { isolation: 'container' } as const;
  /** Status and text for a connection that failed or was refused; refusals are reported. */
  const answer = (target: string, e: Error) => {
    if (!(e instanceof Blocked)) return { status: 502, text: e.message };
    onBlocked(target);
    return { status: 403, text: privateRefusal(target).message };
  };

  const server = http.createServer(async (req, res) => {
    const target = req.url || '';
    try {
      const url = await checkDestination(target, container);
      const via = envProxyFor('http:');
      const { 'proxy-connection': _, 'proxy-authorization': __, ...headers } = req.headers;
      const respond = (r: http.IncomingMessage) => {
        res.writeHead(r.statusCode || 502, r.headers);
        r.pipe(res);
      };
      const upstream = via
        ? http.request({ host: via.hostname, port: via.port || 80, path: target, method: req.method, headers }, respond)
        : http.request(url, { method: req.method, headers, lookup: publicLookup }, respond);
      upstream.on('error', fail);
      res.on('close', () => res.writableFinished || upstream.destroy());
      req.pipe(upstream);
    } catch (e) {
      fail(e as Error);
    }
    function fail(e: Error) {
      const { status, text } = answer(target, e);
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(text);
    }
  });

  // HTTPS and WebSockets arrive as CONNECT host:port.
  server.on('connect', async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const target = `https://${req.url}`;
    let opened = false;
    const fail = (e: Error) => {
      if (opened) return client.destroy();
      const { status, text } = answer(target, e);
      client.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\ncontent-type: text/plain\r\n\r\n${text}`);
    };
    const open = (upstream: net.Socket) => {
      opened = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
      upstream.on('error', fail);
      client.on('close', () => upstream.destroy());
    };
    client.on('error', () => client.destroy());
    try {
      const { hostname, port } = await checkDestination(target, container);
      const via = envProxyFor('https:');
      if (via)
        http
          .request({ host: via.hostname, port: via.port || 80, method: 'CONNECT', path: req.url })
          .on('connect', (r, upstream) => (r.statusCode === 200 ? open(upstream) : (upstream.destroy(), fail(new Error(`${via.host} answered ${r.statusCode}`)))))
          .on('error', fail)
          .end();
      else {
        const upstream = net.connect({ host: bare(hostname), port: Number(port) || 443, lookup: publicLookup }, () => open(upstream));
        upstream.on('error', fail);
      }
    } catch (e) {
      fail(e as Error);
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}
