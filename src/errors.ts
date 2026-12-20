/**
 * The errors the SDK raises.
 *
 * - Everything the SDK decides to throw extends `CookidooError`.
 * - Network failures are not wrapped: they stay fetch's own `TypeError`, and a timeout is a
 *   `RequestTimeoutError`, which extends `TypeError` too. "Did the request reach Cookidoo?" is
 *   therefore `error instanceof TypeError`.
 * - Every class sets `name` explicitly: minifiers rename classes in release builds.
 */

export class CookidooError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CookidooError';
  }
}

/**
 * The session is gone (never logged in, refresh token rejected, or Cookidoo keeps refusing a
 * fresh token): the stored tokens have been cleared. Show the Vorwerk login again.
 */
export class AuthRequiredError extends CookidooError {
  constructor(message = 'You need to log in to Cookidoo again.') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

/** The login redirect can't be used: wrong URL, state mismatch, or Vorwerk reported an error. */
export class LoginError extends CookidooError {
  constructor(message: string) {
    super(message);
    this.name = 'LoginError';
  }
}

/** Longest response body kept on an error: enough for any JSON error, not a whole HTML page. */
const MAX_BODY = 8 * 1024;

/**
 * Cookidoo answered with an error status. `body` is the response text (first 8 KB), which often
 * says what was rejected; `code` is its JSON `code` field when there is one (e.g. "clientError",
 * "validationError"). Specific statuses have their own subclasses: `NotFoundError`,
 * `ForbiddenError` and `RateLimitedError`.
 */
export class CookidooHttpError extends CookidooError {
  readonly status: number;
  readonly body: string;
  readonly code: string | null;
  constructor(request: string, status: number, body: string) {
    const detail = body.trim().replace(/\s+/g, ' ').slice(0, 500);
    super(`${request} → HTTP ${String(status)}${detail ? `: ${detail}` : ''}`);
    this.name = 'CookidooHttpError';
    this.status = status;
    this.body = body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body;
    this.code = jsonCode(body);
  }
}

/**
 * HTTP 404 or 410: the resource doesn't exist. Cookidoo answers 410 Gone for a recipe in "My
 * recipes" that was deleted, so check for this class rather than for `status === 404`.
 */
export class NotFoundError extends CookidooHttpError {
  constructor(request: string, status: number, body: string) {
    super(request, status, body);
    this.name = 'NotFoundError';
  }
}

/**
 * HTTP 403: Cookidoo refused the action for this account. Creating a recipe in "My recipes"
 * without an active subscription gets it, and so do actions the account may not take (e.g.
 * publishing a recipe), so `body` says which.
 */
export class ForbiddenError extends CookidooHttpError {
  constructor(request: string, status: number, body: string) {
    super(request, status, body);
    this.name = 'ForbiddenError';
  }
}

/** HTTP 429: too many requests. `retryAfterSeconds` comes from the Retry-After header, if any. */
export class RateLimitedError extends CookidooHttpError {
  readonly retryAfterSeconds: number | null;
  constructor(request: string, status: number, body: string, retryAfterSeconds: number | null) {
    super(request, status, body);
    this.name = 'RateLimitedError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Vorwerk's login server (CIAM) answered with an error status: OIDC discovery, the token
 * endpoint or a proxy in front of it (e.g. Cloudflare's 403). Not a CookidooHttpError on
 * purpose: a 403 or 404 here says nothing about the user's Cookidoo data (no subscription, a
 * deleted recipe). The session is kept; try again later.
 */
export class AuthServerError extends CookidooError {
  readonly status: number;
  readonly body: string;
  constructor(request: string, status: number, body: string) {
    const detail = body.trim().replace(/\s+/g, ' ').slice(0, 300);
    super(`${request} → HTTP ${String(status)}${detail ? `: ${detail}` : ''}`);
    this.name = 'AuthServerError';
    this.status = status;
    this.body = body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body;
  }
}

/** Cookidoo answered successfully, but not with what the SDK expects (not JSON, missing fields). */
export class UnexpectedResponseError extends CookidooError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UnexpectedResponseError';
  }
}

/**
 * The request took longer than the client's timeout and was aborted. It extends `TypeError`,
 * like fetch's own network errors: the request may or may not have reached Cookidoo.
 */
export class RequestTimeoutError extends TypeError {
  readonly url: string;
  readonly timeoutMs: number;
  constructor(url: string, timeoutMs: number) {
    super(`Request timed out after ${String(timeoutMs)} ms: ${url}`);
    this.name = 'RequestTimeoutError';
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The request got no answer: the network failed. Only for fetches that report that with
 * something other than a `TypeError`: Expo's fetch (the global `fetch` on Expo SDK 58)
 * rejects with `FetchError extends Error` ("fetch failed: … The network connection was
 * lost"), which apps checking `instanceof TypeError` took for a server error. `cause` is what
 * the fetch threw. Like any network failure, a write may or may not have happened.
 */
export class NetworkError extends TypeError {
  readonly url: string;
  constructor(url: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Network request failed: ${url}${detail ? ` (${detail})` : ''}`, { cause });
    this.name = 'NetworkError';
    this.url = url;
    // Hermes versions without ErrorOptions ignore the second argument.
    if (!('cause' in this)) Object.defineProperty(this, 'cause', { value: cause, configurable: true, writable: true });
  }
}

/** Local validation failed; nothing was sent to Cookidoo. */
export class RecipeValidationError extends CookidooError {
  constructor(message: string) {
    super(message);
    this.name = 'RecipeValidationError';
  }
}

/**
 * The recipe was created on Cookidoo but filling in its content (or reloading it) failed. The
 * empty recipe stays in the account: retry with `updateCustomRecipe(recipeId, …)` or delete it.
 * `cause` holds the original error (possibly an AuthRequiredError).
 */
export class IncompleteCustomRecipeError extends CookidooError {
  readonly recipeId: string;
  constructor(recipeId: string, cause: unknown) {
    super(`Custom recipe ${recipeId} was created but could not be filled in`, { cause });
    this.name = 'IncompleteCustomRecipeError';
    this.recipeId = recipeId;
  }
}

/** The error for an HTTP error status, as its most specific class. */
export function httpError(request: string, status: number, body: string, retryAfter?: string | null): CookidooHttpError {
  if (status === 404 || status === 410) return new NotFoundError(request, status, body);
  if (status === 403) return new ForbiddenError(request, status, body);
  if (status === 429) return new RateLimitedError(request, status, body, parseRetryAfter(retryAfter ?? null));
  return new CookidooHttpError(request, status, body);
}

/** Seconds from a Retry-After header: delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - nowMs) / 1000));
}

function jsonCode(body: string): string | null {
  if (!body.trimStart().startsWith('{')) return null;
  try {
    const code = (JSON.parse(body) as { code?: unknown }).code;
    return typeof code === 'string' && code ? code : null;
  } catch {
    return null;
  }
}
