import http from 'node:http';
import { loadListenAddress } from '../config/index.ts';

const UNSPECIFIED: Record<string, string> = { '0.0.0.0': '127.0.0.1', '::': '::1' };

/**
 * The container health probe: asks this instance's own `/readyz` over loopback.
 *
 * The request must pass the same Host allowlist as any other. An operator who puts a
 * reverse proxy in front sets ALLOWED_HOSTS to the public name, and loopback names are then
 * (correctly) refused. So the probe reads the validated listen settings (and nothing else: no database address, no secret) and sends the first
 * allowed hostname as its Host header. The allowlist is not weakened for it and there is no
 * exempt path: a request with any other Host is still answered 403.
 *
 * Returns the exit code: 0 when ready, 1 otherwise, always within `timeoutMs`. It prints
 * nothing and reads only the status line: the response body is never consumed.
 */
export async function runHealthcheck(env: NodeJS.ProcessEnv, timeoutMs = 2_500): Promise<number> {
  let target: { host: string; port: number; hostHeader: string };
  try {
    const settings = loadListenAddress(env);
    const hostHeader = settings.allowedHosts[0];
    if (hostHeader === undefined) return 1;
    target = { host: UNSPECIFIED[settings.host] ?? settings.host, port: settings.port, hostHeader };
  } catch {
    return 1;
  }
  return new Promise<number>((resolve) => {
    // `timeoutMs` bounds the whole probe, not only silence: a peer that keeps sending a
    // little (a response head that never ends) resets an idle timer for ever. Whatever
    // happens first decides the answer once, and the connection is then dropped, so a body
    // that never ends cannot keep this process alive either.
    let settled = false;
    const settle = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      request.destroy();
      resolve(code);
    };
    const request = http.get(
      { host: target.host, port: target.port, path: '/readyz', headers: { host: target.hostHeader }, timeout: timeoutMs, agent: false },
      (response) => { settle(response.statusCode === 200 ? 0 : 1); },
    );
    const deadline = setTimeout(() => { settle(1); }, timeoutMs);
    request.on('timeout', () => { settle(1); });
    request.on('error', () => { settle(1); });
  });
}
