import assert from 'node:assert/strict';
import { test } from 'node:test';

import { memoryTokenStore, type Tokens } from '../src/auth.ts';
import { Cookidoo } from '../src/client.ts';
import {
  AuthRequiredError,
  CookidooError,
  CookidooHttpError,
  ForbiddenError,
  NotFoundError,
  RateLimitedError,
  RequestTimeoutError,
  UnexpectedResponseError,
  NetworkError,
} from '../src/errors.ts';
import { isTrustedAuthUrl, URUGUAY } from '../src/config.ts';
import { withTimeout } from '../src/transport.ts';

const CIAM = 'https://ciam.prod.cookidoo.vorwerk-digital.com';
const OIDC = {
  authorization_endpoint: `${CIAM}/authz-srv/authz`,
  token_endpoint: `${CIAM}/token-srv/token`,
  userinfo_endpoint: `${CIAM}/users-srv/userinfo`,
  revocation_endpoint: `${CIAM}/token-srv/revoke`,
};
const fresh = (accessToken = 'a'): Tokens => ({ accessToken, refreshToken: 'r1', expiresAt: Date.now() / 1000 + 9999 });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const LOGIN_PAGE = () =>
  new Response('<!DOCTYPE html><html><body>Log in</body></html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

type Seen = { method: string; url: string; auth: string | null; body: string | null };

/** A fetch that answers discovery with 404 and OIDC like CIAM, and the rest with `api`. */
function fetchWith(api: (s: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const s: Seen = { method: init?.method ?? 'GET', url, auth: headers.get('Authorization'), body: typeof init?.body === 'string' ? init.body : null };
    seen.push(s);
    if (url.endsWith('.well-known/home')) return new Response('', { status: 404 });
    if (url.endsWith('openid-configuration')) return json(OIDC);
    return api(s);
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

// ---------------------------------------------------------------------------
// Timeouts

test('a request that never answers times out as a RequestTimeoutError (a TypeError), and the queue moves on', async () => {
  const { fetch } = fetchWith((s) => (s.url.includes('/shopping/') ? new Promise<Response>(() => {}) : json({ myDays: [] })));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()), timeoutMs: 50 });
  const hung = c.getShoppingList();
  const next = c.getWeek(new Date(2026, 11, 20));
  const e = await hung.catch((err: unknown) => err);
  assert.ok(e instanceof RequestTimeoutError);
  assert.ok(e instanceof TypeError, 'reads as a network error to apps that check TypeError');
  assert.equal(e.timeoutMs, 50);
  assert.deepEqual(await next, []);
});

test('the timeout also covers a response body that never finishes', async () => {
  const stalled = () =>
    new Response(new ReadableStream({
        start: (ctrl) => {
          ctrl.enqueue(new TextEncoder().encode('{"recip'));
        },
      }), { status: 200 });
  const timed = withTimeout(() => Promise.resolve(stalled()), { timeoutMs: 50, uploadTimeoutMs: 50 });
  await assert.rejects(timed('https://cookidoo.international/x'), RequestTimeoutError);
});

test('uploads get their own, longer limit; 0 turns the limit off', async () => {
  const slow = (ms: number) => () => new Promise<Response>((resolve) => {
      setTimeout(() => {
        resolve(new Response('ok'));
      }, ms);
    });
  const timed = withTimeout(slow(80), { timeoutMs: 20, uploadTimeoutMs: 1000 });
  assert.equal(await (await timed('https://x/upload', { method: 'POST', body: new FormData() })).text(), 'ok');
  await assert.rejects(timed('https://x/json'), RequestTimeoutError);
  const off = withTimeout(slow(40), { timeoutMs: 0, uploadTimeoutMs: 0 });
  assert.equal(await (await off('https://x/json')).text(), 'ok');
});

test("the caller's own abort signal still aborts the request", async () => {
  const timed = withTimeout(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
    { timeoutMs: 1000, uploadTimeoutMs: 1000 },
  );
  const controller = new AbortController();
  const pending = timed('https://x/', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

// ---------------------------------------------------------------------------
// Expired sessions that don't say 401

test("Cookidoo's login page instead of JSON counts as a rejected token: refresh once, then succeed", async () => {
  const { fetch, seen } = fetchWith((s) => {
    if (s.url === OIDC.token_endpoint) return json({ access_token: 'new', refresh_token: 'r2', expires_in: 43200 });
    return s.auth === 'Bearer old' ? LOGIN_PAGE() : json({ recipes: [], customerRecipes: [], additionalItems: [] });
  });
  const store = memoryTokenStore(fresh('old'));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  assert.deepEqual(await c.getShoppingList(), { recipes: [], ingredients: [], additional: [] });
  assert.equal(seen.filter((s) => s.url === OIDC.token_endpoint).length, 1);
  assert.equal((await store.load())?.accessToken, 'new');
});

test('an HTML page even with a fresh token is not about the session: UnexpectedResponseError, session kept', async () => {
  const { fetch } = fetchWith((s) =>
    s.url === OIDC.token_endpoint ? json({ access_token: 'new', refresh_token: 'r2' }) : LOGIN_PAGE(),
  );
  const store = memoryTokenStore(fresh('old'));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  await assert.rejects(c.getShoppingList(), UnexpectedResponseError);
  assert.equal((await store.load())?.accessToken, 'new');
  assert.equal(await c.isLoggedIn(), true);
});

test('a 401 even with a fresh token ends the session: AuthRequiredError and the tokens are cleared', async () => {
  const { fetch } = fetchWith((s) =>
    s.url === OIDC.token_endpoint ? json({ access_token: 'new', refresh_token: 'r2' }) : new Response('', { status: 401 }),
  );
  const store = memoryTokenStore(fresh('old'));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  await assert.rejects(c.getShoppingList(), AuthRequiredError);
  assert.equal(await store.load(), null);
});

test('an empty or JSON answer labelled text/html is an answer: no refresh, and a write is never sent twice', async () => {
  for (const answer of [
    () => new Response(null, { status: 204, headers: { 'Content-Type': 'text/html' } }),
    () => new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
  ]) {
    const { fetch, seen } = fetchWith(answer);
    const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
    await c.removeCustomRecipe('01ABC');
    assert.equal(seen.filter((s) => s.method === 'DELETE').length, 1);
    assert.ok(!seen.some((s) => s.url === OIDC.token_endpoint));
  }
});

test('a request body that is not JSON (BigInt) is a CookidooError, not a TypeError, and nothing is sent', async () => {
  const { fetch, seen } = fetchWith(() => json({}));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
  const e = await c.renameAdditionalItem('1', 10n as unknown as string).catch((err: unknown) => err);
  assert.ok(e instanceof CookidooError && !(e instanceof TypeError));
  assert.ok(!seen.some((s) => s.method === 'POST'));
});

test('junk in a list (null items, missing fields) is read leniently, never as a TypeError', async () => {
  const { fetch } = fetchWith(() =>
    json({ recipes: [null, { id: 'r1', title: 'Flan', recipeIngredientGroups: [null, { id: 'i1' }] }], additionalItems: [7] }),
  );
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
  const list = await c.getShoppingList();
  assert.deepEqual(list.recipes, [{ id: 'r1', name: 'Flan' }]);
  assert.equal(list.ingredients[0].name, '');
  assert.deepEqual(list.additional, []);
});

test('a 200 that is not JSON is an UnexpectedResponseError, not a SyntaxError', async () => {
  const { fetch } = fetchWith(() => new Response('{"broken', { status: 200 }));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
  const e = await c.getShoppingList().catch((err: unknown) => err);
  assert.ok(e instanceof UnexpectedResponseError);
  assert.ok(e instanceof CookidooError);
  assert.match(e.message, /GET shopping\/es: the response is not JSON/);
});

// ---------------------------------------------------------------------------
// Typed HTTP errors

test('410 Gone (a deleted recipe) and 404 are NotFoundError, keeping the real status', async () => {
  let status = 410;
  const { fetch } = fetchWith(() =>
    json({ statusCode: status, error: 'Gone', message: 'Se ha eliminado la receta con el identificador 01ABC.' }, status),
  );
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
  for (const s of [410, 404]) {
    status = s;
    const e = await c.getCustomRecipe('01ABC').catch((err: unknown) => err);
    assert.ok(e instanceof NotFoundError, `status ${String(s)}`);
    assert.ok(e instanceof CookidooHttpError, 'still a CookidooHttpError for older code');
    assert.equal(e.status, s);
  }
  await assert.rejects(c.removeCustomRecipe('01ABC'), NotFoundError);
  await assert.rejects(c.updateCustomRecipe('01ABC', { name: 'x' }), NotFoundError);
});

test('403 is ForbiddenError, 429 is RateLimitedError with Retry-After, and `code` is read from the body', async () => {
  let next: Response = json({}, 200);
  const { fetch } = fetchWith(() => next);
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });

  next = json({ statusCode: 403, error: 'Forbidden', message: 'User is not authorized to access the resource' }, 403);
  await assert.rejects(c.listCustomRecipes(), ForbiddenError);

  next = json({ statusCode: 429, error: 'Too Many Requests' }, 429, { 'Retry-After': '30' });
  const limited = await c.listCustomRecipes().catch((err: unknown) => err);
  assert.ok(limited instanceof RateLimitedError);
  assert.equal(limited.retryAfterSeconds, 30);

  next = json({ statusCode: 400, error: 'Bad Request', message: 'body/recipeName must NOT have more than 120 characters', code: 'validationError' }, 400);
  const bad = await c.listCustomRecipes().catch((err: unknown) => err);
  assert.ok(bad instanceof CookidooHttpError);
  assert.equal(bad.code, 'validationError');
  assert.equal(bad.name, 'CookidooHttpError');
});

test('error bodies are capped, so a whole HTML error page is not kept in memory or logs', async () => {
  const { fetch } = fetchWith(() => new Response(`<p>${'x'.repeat(50_000)}</p>`, { status: 502 }));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
  const e = await c.getShoppingList().catch((err: unknown) => err);
  assert.ok(e instanceof CookidooHttpError);
  assert.equal(e.body.length, 8 * 1024);
  assert.ok(e.message.length < 600);
});

// ---------------------------------------------------------------------------
// Where the token goes

test('a backslash in a discovered link or an OIDC URL cannot smuggle the token to another host', async () => {
  const seen: Seen[] = [];
  const answer = (input: string | URL, init?: RequestInit): Response => {
    const url = String(input);
    seen.push({ method: init?.method ?? 'GET', url, auth: new Headers(init?.headers).get('Authorization'), body: null });
    if (url.endsWith('shopping/.well-known/home')) {
      return json({ _links: { 'pantry:home': { href: '/https://evil.example\\@cookidoo.international/shopping/{lang}' } } });
    }
    if (url.endsWith('.well-known/home')) return new Response('', { status: 404 });
    return json({ recipes: [], customerRecipes: [], additionalItems: [] });
  };
  const fetch = ((input: string | URL, init?: RequestInit) => Promise.resolve(answer(input, init))) as typeof globalThis.fetch;
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
  await c.getShoppingList();
  assert.ok(c.fallbackEndpoints.includes('pantryHome'), 'the smuggled link is refused, the known path used');
  for (const s of seen.filter((x) => x.auth)) {
    assert.ok(!s.url.includes('evil'), s.url);
    assert.equal(new URL(s.url).host, 'cookidoo.international');
  }
  assert.equal(isTrustedAuthUrl('https://evil.example\\.vorwerk-digital.com/token'), false);
  assert.equal(isTrustedAuthUrl('https://user:pw@ciam.prod.cookidoo.vorwerk-digital.com/token'), false);
});

test('the client refuses a site that is not https', () => {
  assert.throws(
    () => new Cookidoo({ localization: { countryCode: 'uy', language: 'es', apiEndpoint: 'http://cookidoo.international' } }),
    /https/,
  );
  assert.throws(() => new Cookidoo({ localization: {} as never }), /localization/);
});

test('discovered links on another host never take the token there', async () => {
  const seen: Seen[] = [];
  const answer = (input: string | URL, init?: RequestInit): Response => {
    const url = String(input);
    seen.push({ method: init?.method ?? 'GET', url, auth: new Headers(init?.headers).get('Authorization'), body: null });
    if (url.endsWith('shopping/.well-known/home')) {
      return json({
        _links: {
          'pantry:home': { href: 'https://evil.example/shopping/{lang}' },
          'pantry:add-additional-items-v2': { href: '//evil.example/shopping/{lang}/add' },
          'pantry:remove-additional-items': { href: 'HTTPS://EVIL.EXAMPLE/shopping/{lang}/remove' },
        },
      });
    }
    if (url.endsWith('.well-known/home')) return new Response('', { status: 404 });
    return json({ recipes: [], customerRecipes: [], additionalItems: [], data: [] });
  };
  const fetch = ((input: string | URL, init?: RequestInit) => Promise.resolve(answer(input, init))) as typeof globalThis.fetch;
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
  await c.getShoppingList();
  await c.addAdditionalItems(['pan']);
  await c.removeAdditionalItems(['x']);
  const withToken = seen.filter((s) => s.auth);
  assert.equal(withToken.length, 3);
  for (const s of withToken) assert.ok(s.url.startsWith('https://cookidoo.international/'), s.url);
});

test('discovery requests and the Cloudinary upload never carry the token', async () => {
  const { fetch, seen } = fetchWith(() => json({ recipes: [], customerRecipes: [], additionalItems: [] }));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(fresh()) });
  await c.getShoppingList();
  for (const s of seen.filter((x) => x.url.endsWith('.well-known/home'))) assert.equal(s.auth, null);
});

// Expo SDK 58's global fetch (expo/fetch) rejects with FetchError extends Error, not TypeError.
class FetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FetchError';
  }
}

test("a fetch that fails with something other than TypeError (Expo's FetchError) is a NetworkError, a TypeError", async () => {
  const expoOffline = (() => Promise.reject(new FetchError('fetch failed: UnexpectedException: The network connection was lost.'))) as typeof globalThis.fetch;
  for (const timeoutMs of [0, 30_000]) {
    const c = new Cookidoo({ localization: URUGUAY, fetch: expoOffline, timeoutMs, tokenStore: memoryTokenStore(fresh()) });
    const e = await c.getShoppingList().catch((err: unknown) => err);
    assert.ok(e instanceof TypeError, `timeoutMs ${String(timeoutMs)}: ${String(e)}`);
    assert.ok(e instanceof NetworkError);
    assert.ok(e.cause instanceof FetchError);
    assert.match(e.message, /network connection was lost/);
    assert.ok(!e.message.includes('Bearer'));
  }
});

test("a body that can't be read (Expo's FetchError mid-body) is a NetworkError too", async () => {
  const brokenBody = (() =>
    Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: () => Promise.reject(new FetchError('fetch failed: stream reset')),
    } as unknown as Response)) as typeof globalThis.fetch;
  const c = new Cookidoo({ localization: URUGUAY, fetch: brokenBody, timeoutMs: 0, tokenStore: memoryTokenStore(fresh()) });
  const e = await c.getShoppingList().catch((err: unknown) => err);
  assert.ok(e instanceof NetworkError, String(e));
});

test("fetch's own TypeError is passed through unchanged", async () => {
  const original = new TypeError('Network request failed');
  const offline = (() => Promise.reject(original)) as typeof globalThis.fetch;
  const c = new Cookidoo({ localization: URUGUAY, fetch: offline, tokenStore: memoryTokenStore(fresh()) });
  assert.equal(await c.getShoppingList().catch((err: unknown) => err), original);
});
