/**
 * The little URL handling the SDK needs, without `URL` or `URLSearchParams`: React Native's
 * own implementations of both are incomplete (no `pathname`, no `searchParams.get`), and Expo's
 * polyfill isn't there in a bare React Native app.
 */

/**
 * Origin (scheme://host[:port], lowercased) of an absolute URL, or null for anything that URL
 * parsers may read differently: a backslash (WHATWG treats it as "/" in http(s) URLs, so
 * "https://evil.example\\@site/" is evil.example's), whitespace, control characters, or
 * credentials before the host. Callers treat null as "not trusted".
 */
export function originOf(url: string): string | null {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(url);
  if (!m) return null;
  const authority = m[2];
  // eslint-disable-next-line no-control-regex -- control characters are exactly what's refused
  if (!authority || /[\\@\s\u0000-\u001f\u007f]/.test(authority) || /[\\\u0000-\u001f\u007f]/.test(url)) return null;
  return `${m[1].toLowerCase()}://${authority.toLowerCase()}`;
}

/** application/x-www-form-urlencoded, as URLSearchParams#toString writes it. */
export function formEncode(params: Record<string, string>): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');
  return Object.entries(params)
    .map(([k, v]) => `${enc(k)}=${enc(v)}`)
    .join('&');
}

/** The first value of each key in a query string (without the leading "?"). */
export function parseQuery(query: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = decode(eq < 0 ? pair : pair.slice(0, eq));
    if (key !== null && !Object.hasOwn(out, key)) out[key] = decode(eq < 0 ? '' : pair.slice(eq + 1)) ?? '';
  }
  return out;
}

function decode(s: string): string | null {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return null; // Malformed %-escape: ignore the pair rather than fail.
  }
}
