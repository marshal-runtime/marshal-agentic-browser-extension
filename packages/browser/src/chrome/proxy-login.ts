/**
 * A proxy that needs a login, named the way curl and Node take it: `HTTPS_PROXY=http://user:password@host:port`.
 *
 * On Linux Chrome takes the proxy's address from the environment and drops the login, so the proxy refuses every page.
 * The login is given to Chrome over its private pipe instead, when the proxy asks for it (CDP Fetch.authRequired), and
 * to nobody else: a website that asks for a password is answered as if this file were not here. Chrome keeps it for
 * the rest of its browser context, also for popups and workers. It never goes on a command line or into a page. With no
 * login in the environment, nothing here does anything.
 */
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CdpConnection } from './cdp.js';

type Environment = Readonly<Record<string, string | undefined>>;

export interface ProxyLogin {
  readonly origin: string;
  readonly username: string;
  readonly password: string;
}

const PROXY_NAMES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
/** A PEM file with the authority of a proxy that opens HTTPS with certificates of its own. */
const PROXY_CA = 'MARSHAL_BROWSER_PROXY_CA';

const parsed = (value: string | undefined): URL | null =>
  value && URL.canParse(value) ? new URL(value) : null;

export function proxyLogins(env: Environment): ProxyLogin[] {
  return PROXY_NAMES.flatMap((name) => {
    const url = parsed(env[name]);
    if (!url?.username) return [];
    return [
      {
        origin: url.origin,
        username: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      },
    ];
  });
}

/** Makes Chrome trust the proxy's own authority, by the hash of its public key, and no other. */
export function proxyAuthorityArgs(env: Environment): string[] {
  const file = env[PROXY_CA];
  if (!file) return [];
  const key = new X509Certificate(readFileSync(file)).publicKey.export({
    type: 'spki',
    format: 'der',
  });
  return [
    `--ignore-certificate-errors-spki-list=${createHash('sha256').update(key).digest('base64')}`,
  ];
}

/** Answers the proxy's question for a login on every tab of this Chrome that `askForLogins` was called for. */
export function answerProxy(cdp: CdpConnection, logins: readonly ProxyLogin[]): void {
  const answered = new Set<string>();
  cdp.onEvent(({ method, params, sessionId }) => {
    const requestId = String(params['requestId']);
    // The tab may be gone by the time of an answer.
    const answerWith = (command: string, more: object = {}): void =>
      void cdp.send(command, { requestId, ...more }, sessionId).catch(() => undefined);
    if (method === 'Fetch.requestPaused') answerWith('Fetch.continueRequest');
    if (method !== 'Fetch.authRequired') return;
    const { source, origin } = params['authChallenge'] as { source?: string; origin: string };
    const login =
      source === 'Proxy' ? logins.find((one) => one.origin === parsed(origin)?.origin) : undefined;
    // Asked twice for one request, the proxy didn't take the login.
    const refused = answered.has(requestId);
    if (login) answered.add(requestId);
    const answer = !login
      ? { response: 'Default' }
      : refused
        ? { response: 'CancelAuth' }
        : {
            response: 'ProvideCredentials',
            username: login.username,
            password: login.password,
          };
    answerWith('Fetch.continueWithAuth', { authChallengeResponse: answer });
  });
}

/** Chrome hands over the question only for requests it shows us, so it shows them all and each goes on unchanged. */
export async function askForLogins(cdp: CdpConnection, sessionId: string): Promise<void> {
  await cdp.send('Fetch.enable', { handleAuthRequests: true }, sessionId);
}
