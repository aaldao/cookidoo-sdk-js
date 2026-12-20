/**
 * HTTP to Cookidoo: timeouts, the one-request-at-a-time queue, the bearer token, the single
 * refresh-and-retry on a rejected token, and mapping answers to results or typed errors. The
 * client above it only says what to send and what the answer means.
 */

import type { Session } from './auth.ts';
import { originOf } from './url.ts';
import { AuthRequiredError, CookidooError, httpError, NetworkError, RequestTimeoutError, UnexpectedResponseError } from './errors.ts';

/** Default limits. A request that takes longer is aborted with RequestTimeoutError. */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** Photo uploads send megabytes over mobile networks: they get longer. */
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;

export type TimeoutOptions = { timeoutMs: number; uploadTimeoutMs: number };

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isUpload(body: unknown): boolean {
  return (typeof FormData !== 'undefined' && body instanceof FormData) || (typeof Blob !== 'undefined' && body instanceof Blob);
}

/**
 * Wraps `fetch` so every exchange, the response body included, ends within the limit:
 * otherwise it's aborted and rejects with RequestTimeoutError. The body is read inside the
 * limit and handed back buffered (Cookidoo's answers are small JSON). A non-positive or
 * non-finite limit disables the limit (the body is still read here). An abort from the
 * caller's own `signal` is passed through. Any other failure of the fetch or of reading the
 * body is a TypeError: fetch's own, or a NetworkError wrapping what it threw.
 * Uses AbortController and setTimeout only (React Native has no AbortSignal.timeout).
 */
export function withTimeout(inner: typeof fetch, { timeoutMs, uploadTimeoutMs }: TimeoutOptions): typeof fetch {
  return (input, init) => {
    const url = urlOf(input);
    const limit = isUpload(init?.body) ? uploadTimeoutMs : timeoutMs;
    const timed = limit > 0 && Number.isFinite(limit);
    const outer = init?.signal ?? null;
    const controller = timed && typeof AbortController === 'function' ? new AbortController() : null;
    const forwardAbort = () => controller?.abort(outer?.reason);
    if (outer?.aborted) controller?.abort(outer.reason);
    else outer?.addEventListener('abort', forwardAbort);
    const exchange = (async () => {
      try {
        const r = await inner(input, controller ? { ...init, signal: controller.signal } : init);
        const text = await r.text();
        // 204/205/304 can't have a body, and an empty one is the same as none.
        return new Response(text === '' ? null : text, { status: r.status, statusText: r.statusText, headers: r.headers });
      } catch (e) {
        throw asNetworkFailure(e, url, outer);
      }
    })();
    if (!timed) return exchange;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new RequestTimeoutError(url, limit)); // before the abort makes the fetch reject too
        controller?.abort();
      }, limit);
    });
    exchange.catch(() => undefined); // The timeout may win the race; don't leave this unhandled.
    return Promise.race([exchange, timeout]).finally(() => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', forwardAbort);
    });
  };
}

/**
 * What a failed fetch (or body read) becomes: a TypeError, so "no answer" is always
 * `instanceof TypeError` whatever fetch the app passes. fetch's own TypeErrors and an abort the
 * caller asked for are kept as they are.
 */
function asNetworkFailure(e: unknown, url: string, callerSignal: AbortSignal | null): unknown {
  if (e instanceof TypeError || callerSignal?.aborted) return e;
  return new NetworkError(url, e);
}

/**
 * An HTML page where JSON was expected. Cookidoo answers a call made with a token it no longer
 * accepts (stale, or another account's) by redirecting to its login page: 200 with HTML rather
 * than a 401. Decided on the body, not the Content-Type alone: an empty or
 * JSON body labelled text/html is an answer, and treating it as a rejected token would replay
 * a write that already happened.
 */
function isHtmlPage(response: Response, text: string): boolean {
  const start = text.trimStart();
  if (!start || start.startsWith('{') || start.startsWith('[')) return false;
  return /^<(!doctype html|html)[\s>]/i.test(start) || (start.startsWith('<') && /\btext\/html\b/i.test(response.headers.get('Content-Type') ?? ''));
}

/** JSON from a response body ('' is null); anything else is an UnexpectedResponseError. */
export function parseJsonBody(text: string, request: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UnexpectedResponseError(`${request}: the response is not JSON`, { cause: e });
  }
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type TransportOptions = {
  /** The localization's site, e.g. https://cookidoo.international (https only). */
  baseUrl: string;
  /** Already wrapped with `withTimeout`. */
  fetch: typeof fetch;
  session: Session;
};

export class Transport {
  private readonly baseUrl: string;
  private readonly baseOrigin: string;
  private readonly fetch: typeof fetch;
  private readonly session: Session;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: TransportOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    const origin = originOf(this.baseUrl);
    if (!origin?.startsWith('https://')) {
      throw new TypeError(`The Cookidoo site must be an https URL, got "${opts.baseUrl}".`);
    }
    this.baseOrigin = origin;
    this.fetch = opts.fetch;
    this.session = opts.session;
  }

  /** Never more than one request to Cookidoo at a time; a failure doesn't block the next. */
  serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * An authenticated request: `target` is a path on the site, or an absolute URL that
   * `trusted` vouches for (the OIDC userinfo endpoint). Answers 2xx with JSON (or empty: null).
   *
   * On a rejected token (401, or the login page instead of JSON) it refreshes once and tries
   * again. A 401 to the fresh token means the session is unusable: it's cleared (unless another
   * login replaced it meanwhile) and it throws AuthRequiredError. An HTML page even with a
   * fresh token is not about the session (maintenance, a filter): UnexpectedResponseError,
   * and the session is kept. Error statuses throw their CookidooHttpError subclass.
   */
  request(
    method: Method,
    target: string,
    { body, accept = 'application/json', trusted = false }: { body?: unknown; accept?: string; trusted?: boolean } = {},
  ): Promise<unknown> {
    const label = `${method} ${target}`;
    let payload: string | undefined;
    try {
      payload = body === undefined ? undefined : JSON.stringify(body);
    } catch (e) {
      // Not a TypeError (BigInt, cycles): callers read TypeError as "the network failed".
      return Promise.reject(new CookidooError(`${label}: the request body can't be sent as JSON`, { cause: e }));
    }
    return this.serial(async () => {
      const url = this.resolve(target, trusted);
      const since = this.session.generation;
      let tokens = await this.session.validTokens();
      for (let attempt = 0; ; attempt++) {
        const r = await this.fetch(url, {
          method,
          headers: {
            Accept: accept,
            Authorization: `Bearer ${tokens.accessToken}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: payload,
        });
        // A body that can't be read is a network failure (TypeError), not an empty answer.
        const text = await r.text();
        const loginPage = r.ok && isHtmlPage(r, text);
        if ((r.status === 401 || loginPage) && attempt === 0) {
          tokens = await this.session.refresh(tokens, since);
          continue;
        }
        if (r.status === 401) {
          // A fresh token was refused too: the session is unusable, so don't keep it around.
          await this.session.invalidate(tokens);
          throw new AuthRequiredError();
        }
        if (loginPage) throw new UnexpectedResponseError(`${label}: Cookidoo answered with an HTML page instead of JSON`);
        if (!r.ok) throw httpError(label, r.status, text, r.headers.get('Retry-After'));
        return parseJsonBody(text, label);
      }
    });
  }

  private resolve(target: string, trusted: boolean): string {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) return `${this.baseUrl}/${target.replace(/^\/+/, '')}`;
    // The bearer token only goes to the site itself or to a URL the caller has vetted.
    if (trusted || originOf(target) === this.baseOrigin) return target;
    // Not a TypeError: callers read TypeError as "the network failed".
    throw new CookidooError(`Refusing to send the Cookidoo token to ${originOf(target) ?? target}.`);
  }
}
