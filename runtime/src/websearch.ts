// Web search, through the one service that the user has set up.
import type { SearchCfg } from './types';
import { resolveKey } from './secrets';

export interface Hit {
  title: string;
  url: string;
  text: string;
}
interface Service {
  request: (cfg: SearchCfg, query: string, count: number, key: string) => [url: string, init: RequestInit];
  hits: (body: any) => any[] | undefined;
  /** Where a hit has its text. */
  text: string;
  why: (body: any) => unknown;
  /** What a status means that its answer does not explain. */
  notes?: Record<number, string>;
}

const SERVICES: Record<SearchCfg['service'], Service> = {
  tavily: {
    request: (_, query, count, key) => [
      'https://api.tavily.com/search',
      { method: 'POST', headers: { ...(key ? { authorization: `Bearer ${key}` } : { 'x-tavily-access-mode': 'keyless' }), 'content-type': 'application/json' }, body: JSON.stringify({ query, max_results: count }) },
    ],
    hits: (b) => b.results,
    text: 'content',
    why: (b) => b.detail?.error ?? b.detail?.[0]?.msg ?? b.error?.message,
  },
  brave: {
    request: (_, q, count, key) => [
      `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q, count: String(count), text_decorations: 'false' })}`,
      { headers: { accept: 'application/json', 'x-subscription-token': key } },
    ],
    hits: (b) => b.web?.results ?? [], // without `web` when nothing was found
    text: 'description',
    why: (b) => b.error?.detail,
  },
  searxng: {
    request: ({ url = '' }, q) => [`${url.replace(/\/+$/, '')}/search?${new URLSearchParams({ q, format: 'json' })}`, { headers: { accept: 'application/json' } }],
    hits: (b) => b.results,
    text: 'content',
    why: () => undefined,
    notes: { 403: 'This SearXNG does not give out JSON. Add "json" to search.formats in its settings.yml.' },
  },
};
const NAMES: Record<SearchCfg['service'], string> = { tavily: 'Tavily', brave: 'Brave Search', searxng: 'SearXNG' };
export const isService = (s: unknown): s is SearchCfg['service'] => typeof s === 'string' && Object.hasOwn(SERVICES, s);

const plain = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

export async function webSearch(cfg: SearchCfg, query: string, count: number, signal: AbortSignal): Promise<Hit[]> {
  const s = SERVICES[cfg.service];
  const name = NAMES[cfg.service];
  const key = resolveKey(cfg.apiKey);
  if (cfg.service !== 'searxng' && !key && (cfg.apiKey || cfg.service !== 'tavily')) throw new Error(`${name} needs an API key. The user can enter it in Settings.`);
  const [url, init] = s.request(cfg, query, count, key);
  let r: Response;
  try {
    // Following a redirect would show the key to another server.
    r = await fetch(url, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: 'error' });
  } catch (e: any) {
    signal.throwIfAborted();
    throw new Error(`${name} could not be reached: ${e?.cause?.message || e?.message || e}`);
  }
  if (r.status === 429 && cfg.service === 'tavily' && !key) throw new Error('Tavily allows only a few searches without a key, and this computer has used them up for now. Try again in a minute. With a free key, which the user can enter in Settings, there are more.');
  const body = await r.json().catch(() => undefined);
  if (!r.ok) throw new Error(`${name} returned ${r.status}: ${plain(body && s.why(body)).slice(0, 300) || s.notes?.[r.status] || r.statusText}`);
  const hits = body && s.hits(body);
  if (!Array.isArray(hits)) throw new Error(`${name} gave an answer that is not a list of results.`);
  return hits
    .filter((h) => /^https?:/i.test(h?.url))
    .slice(0, count)
    .map((h) => ({ title: plain(h.title), url: h.url, text: plain(h[s.text]).slice(0, 1000) }));
}
