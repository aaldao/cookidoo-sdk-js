/**
 * Smoke test against the real Cookidoo and Vorwerk login, without an account:
 *
 *   npm run smoke
 *
 * For every Cookidoo site it checks that endpoint discovery finds every endpoint, that each
 * language answers, and that the SDK's whole error path works against the real servers: an
 * invalid token gets a 401, the refresh is rejected by Vorwerk (invalid_grant), and the SDK ends
 * the session with AuthRequiredError. It also checks the login page and token revocation.
 *
 * Only fake tokens are sent; no account is touched. It makes about 12 requests per site, one
 * at a time. Exits with 1 if anything changed, so a scheduled run notices API drift early.
 */
import {
  AuthRequiredError,
  COUNTRIES,
  Cookidoo,
  DEFAULT_USER_AGENT,
  localizationFor,
  memoryTokenStore,
  type CountryCode,
} from '../src/index.ts';

const FAKE = 'smoke-test-not-a-real-token';
const problems: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) problems.push(what);
};
const pause = () => new Promise((resolve) => setTimeout(resolve, 250));

// One country per site, in its default language; every language is checked separately below.
const sites = new Map<string, CountryCode>();
for (const cc of Object.keys(COUNTRIES) as CountryCode[]) {
  if (!sites.has(COUNTRIES[cc].apiEndpoint)) sites.set(COUNTRIES[cc].apiEndpoint, cc);
}

// --- Login ------------------------------------------------------------------
{
  const c = new Cookidoo({ localization: localizationFor('uy') });
  const { url } = await c.startLogin(); // OIDC discovery passes the SDK's endpoint checks
  const r = await fetch(url, { headers: { 'User-Agent': DEFAULT_USER_AGENT }, redirect: 'manual' });
  check(r.status === 302 && /\/login\b/.test(r.headers.get('location') ?? ''), `login page redirect (HTTP ${String(r.status)})`);
  const store = memoryTokenStore({ accessToken: FAKE, refreshToken: FAKE, expiresAt: Date.now() / 1000 + 9999 });
  const out = new Cookidoo({ localization: localizationFor('uy'), tokenStore: store });
  await out.logout(); // best effort: must not throw, and must clear the store
  check((await store.load()) === null, 'logout clears the session (and revocation does not throw)');
}

// --- Every site ---------------------------------------------------------------
for (const [site, cc] of sites) {
  const store = memoryTokenStore({ accessToken: FAKE, refreshToken: FAKE, expiresAt: Date.now() / 1000 + 9999 });
  const c = new Cookidoo({ localization: localizationFor(cc), tokenStore: store });
  const e = await c.getShoppingList().then(
    () => null,
    (err: unknown) => err,
  );
  check(e instanceof AuthRequiredError, `${site}: invalid token → AuthRequiredError (${e instanceof Error ? e.name : String(e)})`);
  check((await store.load()) === null, `${site}: the rejected session is cleared`);
  check(c.fallbackEndpoints.length === 0, `${site}: discovery found every endpoint${c.fallbackEndpoints.length ? ` (missing ${c.fallbackEndpoints.join(', ')})` : ''}`);
  for (const language of COUNTRIES[cc].languages) {
    const r = await fetch(`${site}/foundation/${language}`, { headers: { 'User-Agent': DEFAULT_USER_AGENT } });
    check(r.ok, `${site}: serves ${language} (HTTP ${String(r.status)})`);
    await pause();
  }
  await pause();
}

console.log(problems.length ? `\n${String(problems.length)} problem(s):\n- ${problems.join('\n- ')}` : '\nAll good.');
process.exit(problems.length ? 1 : 0);
