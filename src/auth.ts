import {
  isTrustedAuthUrl,
  OAUTH_CLIENT_ID,
  OAUTH_REDIRECT_URI,
  OAUTH_SCOPE,
  OIDC_DISCOVERY_URL,
  TOKEN_EXPIRY_MARGIN_S,
  type Localization,
} from './config.ts';
import { AuthRequiredError, AuthServerError, LoginError, UnexpectedResponseError } from './errors.ts';
import { pkcePair, randomState, type CryptoAdapter } from './pkce.ts';
import { formEncode, parseQuery } from './url.ts';

// Kept here too for code that imports them from this module.
export { AuthRequiredError, CookidooHttpError } from './errors.ts';

export type Tokens = {
  accessToken: string;
  refreshToken: string;
  /** Epoch seconds. */
  expiresAt: number;
};

/**
 * Where tokens are persisted. On a phone, use the Keychain/Keystore
 * (expo-secure-store); on Node, a file with 600 permissions or whatever you prefer.
 */
export type TokenStore = {
  load(): Promise<Tokens | null>;
  save(tokens: Tokens): Promise<void>;
  clear(): Promise<void>;
};

/** In memory only: lost when the process exits. */
export function memoryTokenStore(initial: Tokens | null = null): TokenStore {
  let tokens = initial;
  return {
    load: () => Promise.resolve(tokens),
    save: (t) => {
      tokens = t;
      return Promise.resolve();
    },
    clear: () => {
      tokens = null;
      return Promise.resolve();
    },
  };
}

/** True when the access token expires within the margin. Unreadable expiry counts as expiring. */
export function isExpiring(t: Tokens, nowMs = Date.now()): boolean {
  if (!Number.isFinite(t.expiresAt)) return true;
  return nowMs / 1000 >= t.expiresAt - TOKEN_EXPIRY_MARGIN_S;
}

export type PendingLogin = { url: string; verifier: string; state: string };

/** Reads code/state from com.vorwerk.cookidoo://code-grant?code=...&state=... */
export function parseRedirect(url: string): { code?: string; state?: string; error?: string } {
  const q = url.includes('?') ? url.slice(url.indexOf('?') + 1).split('#')[0] : '';
  const p = parseQuery(q);
  return {
    code: p.code || undefined,
    state: p.state || undefined,
    error: p.error_description || p.error || undefined,
  };
}

/** How long an access token lasts when the token endpoint doesn't say (it's ~12 h). */
const DEFAULT_EXPIRES_IN_S = 43200;

function toTokens(payload: Record<string, unknown>, previousRefresh?: string): Tokens {
  const accessToken = payload.access_token;
  const refreshToken = typeof payload.refresh_token === 'string' && payload.refresh_token ? payload.refresh_token : previousRefresh;
  if (typeof accessToken !== 'string' || !accessToken || !refreshToken) {
    throw new UnexpectedResponseError('Unexpected token response');
  }
  const expiresIn = Number(payload.expires_in);
  const lifetime = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_S;
  return { accessToken, refreshToken, expiresAt: Date.now() / 1000 + lifetime };
}

/**
 * OAuth errors (RFC 6749 §5.2) that mean the grant itself is no good: the refresh token was
 * revoked, rotated or expired, or the code was used. CIAM answers a bad one with
 * 400 {"error":"invalid_grant"} (checked 2026-12-20). Other failures (a proxy's HTML page, 5xx)
 * leave the session alone, so a hiccup doesn't log the user out.
 */
const DEAD_GRANT_ERRORS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);

function oauthError(body: string): string | null {
  try {
    const error = (JSON.parse(body) as { error?: unknown }).error;
    return typeof error === 'string' ? error : null;
  } catch {
    return null;
  }
}

type Oidc = {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  revocation_endpoint?: string;
};

/** Checks the discovery document: every endpoint used must be https on Vorwerk's CIAM domain. */
function toOidc(json: unknown): Oidc {
  const doc = (json ?? {}) as Record<string, unknown>;
  const required = (key: string): string => {
    const url = doc[key];
    if (typeof url !== 'string' || !isTrustedAuthUrl(url)) {
      throw new UnexpectedResponseError(`OIDC discovery: ${key} is missing or not on Vorwerk's login domain`);
    }
    return url;
  };
  // An optional endpoint that's missing or not trusted is just not used: a bad revocation or
  // userinfo URL must not take login and refresh down with it.
  const optional = (key: string): string | undefined => {
    const url = doc[key];
    return typeof url === 'string' && isTrustedAuthUrl(url) ? url : undefined;
  };
  return {
    authorization_endpoint: required('authorization_endpoint'),
    token_endpoint: required('token_endpoint'),
    userinfo_endpoint: optional('userinfo_endpoint'),
    revocation_endpoint: optional('revocation_endpoint'),
  };
}


export type SessionOptions = {
  localization: Localization;
  store: TokenStore;
  crypto: CryptoAdapter;
  fetch: typeof fetch;
  userAgent: string;
};

/** OAuth login (auth code + PKCE) against Vorwerk's CIAM, token refresh and logout. */
export class Session {
  private readonly opts: SessionOptions;
  private oidc: Promise<Oidc> | null = null;
  private refreshInFlight: Promise<Tokens> | null = null;
  /** Bumped on logout and login, so work started for one session never lands on another. */
  private gen = 0;

  constructor(opts: SessionOptions) {
    this.opts = opts;
  }

  /** Changes on every logout and login: a request notes it to tell whether its session is still the one. */
  get generation(): number {
    return this.gen;
  }

  private discovery(): Promise<Oidc> {
    this.oidc ??= (async () => {
      const r = await this.opts.fetch(OIDC_DISCOVERY_URL, {
        headers: { Accept: 'application/json', 'User-Agent': this.opts.userAgent },
      });
      const text = await r.text();
      if (!r.ok) throw new AuthServerError('GET OIDC discovery', r.status, text);
      try {
        return toOidc(JSON.parse(text));
      } catch (e) {
        if (e instanceof UnexpectedResponseError) throw e;
        throw new UnexpectedResponseError('OIDC discovery: the response is not JSON', { cause: e });
      }
    })().catch((e: unknown) => {
      this.oidc = null;
      throw e;
    });
    return this.oidc;
  }

  /** URL of the OIDC userinfo endpoint (the Vorwerk account); vetted by discovery. */
  async userInfoEndpoint(): Promise<string> {
    const url = (await this.discovery()).userinfo_endpoint;
    if (!url) throw new UnexpectedResponseError('OIDC discovery has no userinfo_endpoint');
    return url;
  }

  /** Builds the Vorwerk login URL. The user types their password there, never in your app. */
  async startLogin(): Promise<PendingLogin> {
    const oidc = await this.discovery();
    const { verifier, challenge } = await pkcePair(this.opts.crypto);
    const state = randomState(this.opts.crypto);
    const params = formEncode({
      response_type: 'code',
      client_id: OAUTH_CLIENT_ID,
      redirect_uri: OAUTH_REDIRECT_URI,
      market: this.opts.localization.countryCode,
      scope: OAUTH_SCOPE,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ui_locales: this.opts.localization.language,
    });
    return { url: `${oidc.authorization_endpoint}?${params}`, verifier, state };
  }

  /** Exchanges the redirect's code for tokens and saves them to the store. */
  async finishLogin(pending: PendingLogin, redirectUrl: string): Promise<Tokens> {
    if (typeof redirectUrl !== 'string' || !redirectUrl.startsWith(OAUTH_REDIRECT_URI)) {
      throw new LoginError(`Not the Cookidoo login redirect (expected ${OAUTH_REDIRECT_URI}…)`);
    }
    const { code, state, error } = parseRedirect(redirectUrl);
    if (error) throw new LoginError(`Vorwerk rejected the login: ${error}`);
    if (!state || state !== pending.state) throw new LoginError('OAuth state mismatch');
    if (!code) throw new LoginError('The redirect has no authorization code');
    // A refresh still in flight for the previous session must not overwrite this one.
    this.gen++;
    const tokens = toTokens(
      await this.tokenRequest({
        grant_type: 'authorization_code',
        code,
        redirect_uri: OAUTH_REDIRECT_URI,
        code_verifier: pending.verifier,
        client_id: OAUTH_CLIENT_ID,
      }),
    );
    await this.opts.store.save(tokens);
    return tokens;
  }

  /**
   * Forgets the session on this device, then asks Vorwerk to revoke its refresh token (RFC
   * 7009) so a copy of it is useless too. It resolves once the local session is gone; the
   * revocation carries on in the background, best effort (failures are ignored).
   */
  async logout({ revoke = true }: { revoke?: boolean } = {}): Promise<void> {
    const tokens = await this.opts.store.load().catch(() => null);
    await this.clear();
    if (revoke && tokens?.refreshToken) void this.revoke(tokens.refreshToken).catch(() => undefined);
  }

  private async revoke(refreshToken: string): Promise<void> {
    const endpoint = (await this.discovery()).revocation_endpoint;
    if (!endpoint) return;
    await this.opts.fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': this.opts.userAgent,
      },
      body: formEncode({ token: refreshToken, token_type_hint: 'refresh_token', client_id: OAUTH_CLIENT_ID }),
    });
  }

  /**
   * Drops the stored tokens if they're still `tokens` (Cookidoo refused them). If another
   * login or refresh has replaced them since, that session is left alone.
   */
  async invalidate(tokens: Tokens): Promise<void> {
    const stored = await this.opts.store.load().catch(() => null);
    if (stored && stored.refreshToken !== tokens.refreshToken) return;
    await this.clear();
  }

  /** Drops the stored tokens (the session is no longer usable). */
  async clear(): Promise<void> {
    this.gen++;
    await this.opts.store.clear();
  }

  /** Valid tokens (refreshed if about to expire). No session: AuthRequiredError. */
  async validTokens(): Promise<Tokens> {
    const t = await this.opts.store.load();
    if (!t?.accessToken || !t.refreshToken) throw new AuthRequiredError();
    return isExpiring(t) ? this.refresh(t) : t;
  }

  /**
   * Refreshes only once even if several calls ask at the same time: the server rotates the
   * refresh token, so a second refresh with the old one would be rejected. If Vorwerk rejects
   * the refresh token, the tokens are cleared and it throws AuthRequiredError (no retry loops);
   * any other failure keeps them for the next try.
   *
   * Several clients may share one TokenStore (e.g. one per localization). If another one
   * rotated the refresh token first, Vorwerk rejects ours: the tokens it stored are used
   * instead of ending the session.
   *
   * `since` is the `generation` the caller started with: if there was a logout or a login
   * since, its session is gone and it gets AuthRequiredError, without touching the new one.
   */
  refresh(current: Tokens, since: number = this.gen): Promise<Tokens> {
    if (since !== this.gen) return Promise.reject(new AuthRequiredError());
    this.refreshInFlight ??= (async () => {
      const generation = this.gen;
      let base = current;
      try {
        // The store may have moved on since `current` was read: a logout, a new login, or a
        // refresh by another client sharing it. Use what's there rather than refreshing a
        // session that's gone, which could overwrite the new one.
        const stored = await this.opts.store.load();
        if (!stored) throw new AuthRequiredError();
        if (stored.refreshToken !== base.refreshToken) {
          if (!isExpiring(stored)) return stored;
          base = stored;
        }
        const next = toTokens(
          await this.tokenRequest({
            grant_type: 'refresh_token',
            refresh_token: base.refreshToken,
            client_id: OAUTH_CLIENT_ID,
          }),
          base.refreshToken,
        );
        // Logged out (or in again) while the refresh was in flight: don't bring the old session back.
        if (generation !== this.gen) throw new AuthRequiredError();
        await this.opts.store.save(next);
        return next;
      } catch (e) {
        if (!(e instanceof AuthRequiredError)) throw e;
        // Rotated by another client sharing the store (same session): use its tokens.
        const replacement = generation === this.gen ? await this.replacementFor(base) : null;
        if (replacement) return replacement;
        await this.invalidate(base);
        throw e;
      } finally {
        this.refreshInFlight = null;
      }
    })();
    return this.refreshInFlight;
  }

  /** The stored session, if it's a usable one other than `tokens` (rotated or logged in again). */
  private async replacementFor(tokens: Tokens): Promise<Tokens | null> {
    const stored = await this.opts.store.load().catch(() => null);
    if (!stored?.accessToken || !stored.refreshToken || stored.refreshToken === tokens.refreshToken) return null;
    return isExpiring(stored) ? null : stored;
  }

  private async tokenRequest(body: Record<string, string>): Promise<Record<string, unknown>> {
    const oidc = await this.discovery();
    const r = await this.opts.fetch(oidc.token_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': this.opts.userAgent,
      },
      body: formEncode(body),
    });
    const text = await r.text();
    if (!r.ok) {
      const error = oauthError(text);
      if (r.status === 401 || (r.status === 400 && error !== null && DEAD_GRANT_ERRORS.has(error))) {
        throw new AuthRequiredError();
      }
      // Never put the request in the error: it holds the code or the refresh token.
      throw new AuthServerError(`POST token endpoint (${body.grant_type})`, r.status, text);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new UnexpectedResponseError('Token endpoint: the response is not JSON', { cause: e });
    }
    if (typeof json !== 'object' || json === null) throw new UnexpectedResponseError('Unexpected token response');
    return json as Record<string, unknown>;
  }
}
