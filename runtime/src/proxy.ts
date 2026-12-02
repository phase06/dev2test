import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

/** Local model servers and SSH tunnels, which a corporate no_proxy often lists only as "localhost". */
const LOOPBACK = ['localhost', '127.0.0.1', '::1'];

/**
 * Node's fetch ignores http_proxy / https_proxy, so behind a corporate proxy every request to the
 * internet times out. Route fetch through them when set; no_proxy hosts and loopback connect directly.
 */
export function useEnvProxy() {
  const env = process.env;
  if (!(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY)) return false;
  const noProxy = [env.no_proxy ?? env.NO_PROXY ?? '', ...LOOPBACK].filter(Boolean).join(',');
  setGlobalDispatcher(new EnvHttpProxyAgent({ noProxy }));
  return true;
}
