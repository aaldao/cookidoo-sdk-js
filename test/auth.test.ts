import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isExpiring, memoryTokenStore, parseRedirect, type Tokens } from '../src/auth.ts';
import { Cookidoo } from '../src/client.ts';
import { URUGUAY } from '../src/config.ts';
import { AuthRequiredError, AuthServerError, CookidooHttpError, LoginError, UnexpectedResponseError } from '../src/errors.ts';

const CIAM = 'https://ciam.prod.cookidoo.vorwerk-digital.com';
const OIDC = {
  authorization_endpoint: `${CIAM}/authz-srv/authz`,
  token_endpoint: `${CIAM}/token-srv/token`,
  userinfo_endpoint: `${CIAM}/users-srv/userinfo`,
  revocation_endpoint: `${CIAM}/token-srv/revoke`,
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const expired = (): Tokens => ({ accessToken: 'old', refreshToken: 'SECRET-REFRESH', expiresAt: 0 });

type Seen = { method: string; url: string; body: string | null };

function ciam(token: (body: string) => Response | Promise<Response>, discovery: unknown = OIDC) {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? init.body : null;
    seen.push({ method: init?.method ?? 'GET', url, body });
    if (url.endsWith('openid-configuration')) return json(discovery);
    if (url === OIDC.token_endpoint) return token(body ?? '');
    if (url === OIDC.revocation_endpoint) return new Response('OK', { status: 200 });
    if (url.endsWith('.well-known/home')) return new Response('', { status: 404 });
    return json({ recipes: [], customerRecipes: [], additionalItems: [] });
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

// ---------------------------------------------------------------------------
// Refresh: only a dead grant ends the session

test("a refresh token Vorwerk rejects (400 invalid_grant, as CIAM answers) ends the session", async () => {
  const { fetch } = ciam(() =>
    json({ code: '', error: 'invalid_grant', error_description: 'invalid refresh_token or revoked or renewed' }, 400),
  );
  const store = memoryTokenStore(expired());
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  await assert.rejects(c.getShoppingList(), AuthRequiredError);
  assert.equal(await store.load(), null);
});

test('a proxy page (400 HTML), a 403 or a 5xx from the token endpoint keeps the session for the next try', async () => {
  for (const answer of [
    () => new Response('<html>Cloudflare</html>', { status: 400, headers: { 'Content-Type': 'text/html' } }),
    () => new Response('<html>blocked</html>', { status: 403 }),
    () => json({ error: 'server_error' }, 503),
  ]) {
    const { fetch } = ciam(answer);
    const store = memoryTokenStore(expired());
    const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
    const e = await c.getShoppingList().catch((err: unknown) => err);
    assert.ok(e instanceof AuthServerError, String(e));
    // Not a CookidooHttpError: a 403 from the login server must not read as "no subscription".
    assert.ok(!(e instanceof CookidooHttpError) && !(e instanceof AuthRequiredError));
    assert.equal((await store.load())?.refreshToken, 'SECRET-REFRESH', 'tokens kept');
    assert.ok(!e.message.includes('SECRET-REFRESH'), 'the refresh token never appears in an error');
  }
});

test('a token response with an unreadable expiry gets the default lifetime instead of NaN', async () => {
  const { fetch } = ciam(() => json({ access_token: 'new', refresh_token: 'r2', expires_in: 'soon' }));
  const store = memoryTokenStore(expired());
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  await c.getShoppingList();
  const t = await store.load();
  assert.ok(t && Number.isFinite(t.expiresAt) && t.expiresAt > Date.now() / 1000 + 40000);
  assert.equal(isExpiring({ accessToken: 'a', refreshToken: 'r', expiresAt: Number.NaN }), true);
});

test('a token response without an access token is an UnexpectedResponseError', async () => {
  const { fetch } = ciam(() => json({ token_type: 'Bearer' }));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(expired()) });
  await assert.rejects(c.getShoppingList(), UnexpectedResponseError);
});

// ---------------------------------------------------------------------------
// OIDC discovery is checked before any token goes anywhere

test('OIDC endpoints outside https://*.vorwerk-digital.com are refused before anything is sent', async () => {
  for (const tokenEndpoint of ['https://evil.example/token', 'http://ciam.prod.cookidoo.vorwerk-digital.com/token', 'https://vorwerk-digital.com.evil.example/token']) {
    const { fetch, seen } = ciam(() => json({ access_token: 'x', refresh_token: 'y' }), { ...OIDC, token_endpoint: tokenEndpoint });
    const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore(expired()) });
    await assert.rejects(c.getShoppingList(), UnexpectedResponseError, tokenEndpoint);
    assert.ok(!seen.some((s) => s.method === 'POST'), `nothing posted to ${tokenEndpoint}`);
  }
});

test('the userinfo endpoint gets the token only once discovery vouched for it', async () => {
  const { fetch } = ciam(() => json({}), { ...OIDC, userinfo_endpoint: 'https://evil.example/userinfo' });
  const c = new Cookidoo({
    localization: URUGUAY,
    fetch,
    tokenStore: memoryTokenStore({ accessToken: 't', refreshToken: 'r', expiresAt: Date.now() / 1000 + 9999 }),
  });
  await assert.rejects(c.getAccount(), UnexpectedResponseError);
});

// ---------------------------------------------------------------------------
// Login redirect

test('finishLogin only accepts the Cookidoo redirect, with this login state', async () => {
  const { fetch, seen } = ciam(() => json({ access_token: 'a', refresh_token: 'r', expires_in: 43200 }));
  const c = new Cookidoo({ localization: URUGUAY, fetch });
  const pending = await c.startLogin();
  for (const url of [
    `https://evil.example/cb?code=c&state=${pending.state}`,
    'com.vorwerk.cookidoo://code-grant?code=c',
    `com.vorwerk.cookidoo://code-grant?state=${pending.state}`,
    `com.vorwerk.cookidoo://code-grant?error=access_denied&state=${pending.state}`,
  ]) {
    await assert.rejects(c.finishLogin(pending, url), LoginError, url);
  }
  assert.ok(!seen.some((s) => s.url === OIDC.token_endpoint), 'no code exchanged');
  await c.finishLogin(pending, `com.vorwerk.cookidoo://code-grant?code=c&state=${pending.state}`);
  assert.equal(await c.isLoggedIn(), true);
});

test('startLogin: PKCE S256, the market and language, and the scope encoded as a form', async () => {
  const { fetch } = ciam(() => json({}));
  const c = new Cookidoo({ localization: URUGUAY, fetch });
  const { url, verifier, state } = await c.startLogin();
  assert.ok(url.startsWith(`${OIDC.authorization_endpoint}?`));
  const q = new URL(url).searchParams;
  assert.equal(q.get('scope'), 'openid profile email offline offline_access');
  assert.equal(q.get('redirect_uri'), 'com.vorwerk.cookidoo://code-grant');
  assert.equal(q.get('market'), 'uy');
  assert.equal(q.get('ui_locales'), 'es');
  assert.equal(q.get('state'), state);
  assert.ok(verifier.length >= 43 && verifier.length <= 128, 'RFC 7636 verifier length');
});

test('parseRedirect decodes values, ignores the fragment and survives malformed escapes', () => {
  assert.deepEqual(parseRedirect('com.vorwerk.cookidoo://code-grant?code=a%2Bb&state=x+y#frag'), {
    code: 'a+b',
    state: 'x y',
    error: undefined,
  });
  assert.deepEqual(parseRedirect('com.vorwerk.cookidoo://code-grant?code=%E0%A4%A&state=s'), { code: undefined, state: 's', error: undefined });
  assert.equal(parseRedirect('com.vorwerk.cookidoo://code-grant?error=access_denied&error_description=No').error, 'No');
});

// ---------------------------------------------------------------------------
// Logout

test('logout forgets the session and asks Vorwerk to revoke the refresh token', async () => {
  const { fetch, seen } = ciam(() => json({}));
  const store = memoryTokenStore({ accessToken: 'a', refreshToken: 'SECRET-REFRESH', expiresAt: Date.now() / 1000 + 9999 });
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  await c.logout();
  assert.equal(await store.load(), null);
  await new Promise((resolve) => setTimeout(resolve, 20)); // the revocation runs in the background
  const revoke = seen.find((s) => s.url === OIDC.revocation_endpoint);
  assert.ok(revoke);
  const form = new URLSearchParams(revoke.body ?? '');
  assert.equal(form.get('token'), 'SECRET-REFRESH');
  assert.equal(form.get('token_type_hint'), 'refresh_token');
  assert.equal(form.get('client_id'), 'mobile-android');
});

test('logout never fails or hangs on the revocation, and { revoke: false } sends nothing', async () => {
  const hung = (async (input: string | URL) => {
    if (String(input).endsWith('openid-configuration')) return json(OIDC);
    return new Promise<Response>(() => {});
  }) as typeof globalThis.fetch;
  const store = memoryTokenStore({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() / 1000 + 9999 });
  const c = new Cookidoo({ localization: URUGUAY, fetch: hung, tokenStore: store });
  const started = Date.now();
  await c.logout(); // instant: it doesn't wait for Vorwerk
  assert.ok(Date.now() - started < 100);
  assert.equal(await store.load(), null);

  const { fetch, seen } = ciam(() => json({}));
  const quiet = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 }) });
  await quiet.logout({ revoke: false });
  assert.equal(seen.length, 0);
});

// ---------------------------------------------------------------------------
// Races

test('two clients sharing a TokenStore refresh at once: the loser adopts the winner tokens instead of logging out', async () => {
  let rotations = 0;
  const { fetch } = ciam(async (body) => {
    const rt = new URLSearchParams(body).get('refresh_token');
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (rt === 'SECRET-REFRESH' && rotations === 0) {
      rotations++;
      return json({ access_token: 'new', refresh_token: 'r2', expires_in: 43200 });
    }
    return json({ error: 'invalid_grant', error_description: 'renewed' }, 400);
  });
  const store = memoryTokenStore(expired());
  const a = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  const b = new Cookidoo({ localization: { countryCode: 'es', language: 'es-ES', apiEndpoint: 'https://cookidoo.es' }, fetch, tokenStore: store });
  await Promise.all([a.getShoppingList(), b.getShoppingList()]);
  assert.equal((await store.load())?.refreshToken, 'r2');
  assert.equal(rotations, 1);
});

test('logging out while a refresh is in flight does not bring the session back', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { fetch } = ciam(async () => {
    await gate;
    return json({ access_token: 'new', refresh_token: 'r2', expires_in: 43200 });
  });
  const store = memoryTokenStore(expired());
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  const reading = c.getShoppingList().catch((err: unknown) => err);
  await new Promise((resolve) => setTimeout(resolve, 20)); // the refresh is waiting on the gate
  await c.logout({ revoke: false });
  release();
  assert.ok((await reading) instanceof AuthRequiredError);
  assert.equal(await store.load(), null);
});

test('a body that breaks off mid-read is a network error (TypeError), even with the timeout off', async () => {
  const broken = () =>
    new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('{"recipes":'));
          ctrl.error(new TypeError('network connection was lost'));
        },
      }),
      { status: 200 },
    );
  const { fetch } = ciam(() => json({}));
  const flaky = ((input: string | URL, init?: RequestInit) =>
    String(input).includes('/shopping/') ? Promise.resolve(broken()) : fetch(input, init)) as typeof globalThis.fetch;
  for (const timeoutMs of [0, 30_000]) {
    const c = new Cookidoo({
      localization: URUGUAY,
      fetch: flaky,
      timeoutMs,
      tokenStore: memoryTokenStore({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() / 1000 + 9999 }),
    });
    const e = await c.getShoppingList().catch((err: unknown) => err);
    assert.ok(e instanceof TypeError, `timeoutMs ${String(timeoutMs)}: ${String(e)}`);
  }
});

for (const [when, failing] of [
  ['before its refresh', [1]],
  ['after its refresh', [1, 2]],
] as const) {
  test(`a request in flight across a logout and a new login does not touch the new session (401 ${when})`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const { fetch, seen } = ciam((body) =>
      body.includes('grant_type=authorization_code')
        ? json({ access_token: 'NEW', refresh_token: 'rNEW', expires_in: 43200 })
        : json({ access_token: 'B', refresh_token: 'rB', expires_in: 43200 }),
    );
    const api = ((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes('/shopping/') || url.includes('.well-known')) return fetch(input, init);
      calls++;
      const answer = () => new Response('', { status: 401 });
      return calls === failing.length ? gate.then(answer) : Promise.resolve(answer());
    }) as typeof globalThis.fetch;
    const store = memoryTokenStore({ accessToken: 'A', refreshToken: 'rA', expiresAt: Date.now() / 1000 + 9999 });
    const c = new Cookidoo({ localization: URUGUAY, fetch: api, tokenStore: store });
    const reading = c.getShoppingList().catch((err: unknown) => err);
    await new Promise((resolve) => setTimeout(resolve, 20)); // the request waits on the gate
    await c.logout({ revoke: false });
    const pending = await c.startLogin();
    await c.finishLogin(pending, `com.vorwerk.cookidoo://code-grant?code=c&state=${pending.state}`);
    const refreshes = seen.filter((x) => x.body?.includes('grant_type=refresh_token')).length;
    release();
    assert.ok((await reading) instanceof AuthRequiredError);
    assert.equal((await store.load())?.refreshToken, 'rNEW', 'the new session survives');
    assert.equal(seen.filter((x) => x.body?.includes('grant_type=refresh_token')).length, refreshes, 'no refresh after the new login');
  });
}

test('a refresh in flight for the old session does not overwrite a new login', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { fetch } = ciam(async (body) => {
    if (new URLSearchParams(body).get('grant_type') === 'refresh_token') {
      await gate;
      return json({ access_token: 'old-account', refresh_token: 'r-old', expires_in: 43200 });
    }
    return json({ access_token: 'new-account', refresh_token: 'r-new', expires_in: 43200 });
  });
  const store = memoryTokenStore(expired());
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: store });
  const reading = c.getShoppingList().catch((err: unknown) => err);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pending = await c.startLogin();
  await c.finishLogin(pending, `com.vorwerk.cookidoo://code-grant?code=c&state=${pending.state}`);
  release();
  assert.ok((await reading) instanceof AuthRequiredError);
  assert.equal((await store.load())?.accessToken, 'new-account');
});

test('a bad optional OIDC endpoint (revocation, userinfo) does not block login', async () => {
  const { fetch, seen } = ciam(() => json({ access_token: 'a', refresh_token: 'r', expires_in: 43200 }), {
    ...OIDC,
    revocation_endpoint: 'https://evil.example/revoke',
    userinfo_endpoint: null,
  });
  const c = new Cookidoo({ localization: URUGUAY, fetch });
  const pending = await c.startLogin();
  await c.finishLogin(pending, `com.vorwerk.cookidoo://code-grant?code=c&state=${pending.state}`);
  await assert.rejects(c.getAccount(), /no userinfo_endpoint/);
  await c.logout();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!seen.some((s) => s.url.includes('evil.example')));
});
