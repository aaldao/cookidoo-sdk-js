/**
 * Cookidoo constants.
 *
 * Everything Vorwerk may change without notice lives here. Values taken from
 * miaucl/cookidoo-api (cookidoo_api/const.py and localization.json).
 */

import { originOf } from './url.ts';

export const CIAM_BASE_URL = 'https://ciam.prod.cookidoo.vorwerk-digital.com';
export const OIDC_DISCOVERY_URL = `${CIAM_BASE_URL}/.well-known/openid-configuration`;

/**
 * Tokens are only ever sent to HTTPS hosts in Vorwerk's CIAM domain. Every endpoint OIDC
 * discovery lists is on the CIAM host today (checked 2026-12-20); the domain, rather than that
 * host, leaves room for Vorwerk to move one without breaking logins in apps that update slowly.
 */
const TRUSTED_AUTH_DOMAIN = 'vorwerk-digital.com';

/** True for an https URL on Vorwerk's CIAM domain, where OAuth requests and tokens may go. */
export function isTrustedAuthUrl(url: string): boolean {
  const origin = originOf(url);
  if (!origin?.startsWith('https://')) return false;
  const host = origin.slice('https://'.length).replace(/:\d+$/, '');
  return host === TRUSTED_AUTH_DOMAIN || host.endsWith(`.${TRUSTED_AUTH_DOMAIN}`);
}

/** Public client of the official Android app (auth code + PKCE, no secret). */
export const OAUTH_CLIENT_ID = 'mobile-android';
export const OAUTH_REDIRECT_URI = 'com.vorwerk.cookidoo://code-grant';
export const OAUTH_SCOPE = 'openid profile email offline offline_access';

/** Refresh a bit before the access token expires (it lasts ~12 h). */
export const TOKEN_EXPIRY_MARGIN_S = 300;

export type Localization = {
  /** Market, e.g. "uy". */
  countryCode: string;
  /** API language, e.g. "es". */
  language: string;
  /** The country's Cookidoo site, e.g. "https://cookidoo.international". */
  apiEndpoint: string;
};

export type CountrySite = {
  /** The country's Cookidoo site. */
  apiEndpoint: string;
  /** Languages the site serves. */
  languages: readonly string[];
  /** Used by `localizationFor` when no language is given. */
  defaultLanguage: string;
};

/** Languages of https://cookidoo.international, shared by every country without its own site. */
const INTERNATIONAL_LANGUAGES = ['en', 'fr', 'el', 'hu', 'id', 'pt-BR', 'ro', 'zh-Hans', 'es', 'vi'] as const;

const intl = (defaultLanguage: (typeof INTERNATIONAL_LANGUAGES)[number]): CountrySite => ({
  apiEndpoint: 'https://cookidoo.international',
  languages: INTERNATIONAL_LANGUAGES,
  defaultLanguage,
});

/**
 * Every country in cookidoo-api's localization.json, keyed by country code.
 * Checked on 2026-09-30: every site and site/language pair answers, and
 * endpoint discovery works on every site. An account reads its data
 * in every international language and on every European site; au, ca, mx and
 * us keep their data separately. Other countries' logins are untested.
 *
 * Default language: the country's main language when its site serves it,
 * otherwise English. On be/ch/ca it matches the language the site opens in.
 */
const SITES = {
  ae: intl('en'),
  ar: intl('es'),
  at: { apiEndpoint: 'https://cookidoo.at', languages: ['de-AT'], defaultLanguage: 'de-AT' },
  au: { apiEndpoint: 'https://cookidoo.com.au', languages: ['en-AU'], defaultLanguage: 'en-AU' },
  be: { apiEndpoint: 'https://cookidoo.be', languages: ['nl-BE', 'en', 'fr-BE', 'de-BE'], defaultLanguage: 'nl-BE' },
  bn: intl('en'),
  br: intl('pt-BR'),
  ca: { apiEndpoint: 'https://cookidoo.ca', languages: ['en-CA', 'fr-CA'], defaultLanguage: 'en-CA' },
  ch: { apiEndpoint: 'https://cookidoo.ch', languages: ['en', 'fr-CH', 'de-CH', 'it-CH'], defaultLanguage: 'de-CH' },
  cl: intl('es'),
  co: intl('es'),
  cy: intl('el'),
  cz: { apiEndpoint: 'https://cookidoo.cz', languages: ['cs'], defaultLanguage: 'cs' },
  de: { apiEndpoint: 'https://cookidoo.de', languages: ['de-DE'], defaultLanguage: 'de-DE' },
  dk: intl('en'),
  ee: intl('en'),
  es: { apiEndpoint: 'https://cookidoo.es', languages: ['es-ES'], defaultLanguage: 'es-ES' },
  fr: { apiEndpoint: 'https://cookidoo.fr', languages: ['fr-FR'], defaultLanguage: 'fr-FR' },
  gb: { apiEndpoint: 'https://cookidoo.co.uk', languages: ['en-GB'], defaultLanguage: 'en-GB' },
  gr: intl('el'),
  gt: intl('es'),
  hu: intl('hu'),
  id: intl('id'),
  ie: { apiEndpoint: 'https://cookidoo.co.uk', languages: ['en-GB'], defaultLanguage: 'en-GB' },
  il: intl('en'),
  is: intl('en'),
  it: { apiEndpoint: 'https://cookidoo.it', languages: ['it-IT'], defaultLanguage: 'it-IT' },
  kw: intl('en'),
  lt: intl('en'),
  lu: { apiEndpoint: 'https://cookidoo.be', languages: ['nl-BE', 'en', 'fr-BE', 'de-BE'], defaultLanguage: 'fr-BE' },
  ma: intl('fr'),
  mt: intl('en'),
  mx: { apiEndpoint: 'https://cookidoo.mx', languages: ['es-MX'], defaultLanguage: 'es-MX' },
  my: intl('en'),
  nl: { apiEndpoint: 'https://cookidoo.be', languages: ['nl-BE', 'en', 'fr-BE', 'de-BE'], defaultLanguage: 'nl-BE' },
  no: intl('en'),
  nz: { apiEndpoint: 'https://cookidoo.com.au', languages: ['en-AU'], defaultLanguage: 'en-AU' },
  pa: intl('es'),
  pe: intl('es'),
  ph: intl('en'),
  pl: { apiEndpoint: 'https://cookidoo.pl', languages: ['pl'], defaultLanguage: 'pl' },
  pt: { apiEndpoint: 'https://cookidoo.pt', languages: ['pt-PT'], defaultLanguage: 'pt-PT' },
  py: intl('es'),
  ro: intl('ro'),
  sa: intl('en'),
  se: intl('en'),
  sg: intl('en'),
  th: intl('en'),
  tr: { apiEndpoint: 'https://cookidoo.com.tr', languages: ['tr-TR'], defaultLanguage: 'tr-TR' },
  ua: intl('en'),
  us: { apiEndpoint: 'https://cookidoo.thermomix.com', languages: ['en-US'], defaultLanguage: 'en-US' },
  uy: intl('es'),
  vn: intl('vi'),
  za: intl('en'),
} satisfies Record<string, CountrySite>;

export type CountryCode = keyof typeof SITES;

export const COUNTRIES: Readonly<Record<CountryCode, CountrySite>> = SITES;

/**
 * The localization for a country, in its default language or in `language`,
 * which must be one the country's site serves.
 */
export function localizationFor(countryCode: CountryCode, language?: string): Localization {
  const site: CountrySite | undefined = COUNTRIES[countryCode];
  if (!site) throw new Error(`Unknown country code: ${countryCode}`);
  const lang = language ?? site.defaultLanguage;
  if (!site.languages.includes(lang)) {
    throw new Error(`${countryCode} does not serve "${lang}"; use one of: ${site.languages.join(', ')}`);
  }
  return { countryCode, language: lang, apiEndpoint: site.apiEndpoint };
}

/** Uruguay uses the "international" site in Spanish. */
export const URUGUAY: Localization = localizationFor('uy');

/** Where an account from a country without its own entry in COUNTRIES is served. */
const INTERNATIONAL = intl('en');

function pickLanguage(site: CountrySite, wanted: string | null | undefined): string {
  if (!wanted) return site.defaultLanguage;
  const lower = wanted.toLowerCase().replace(/_/g, '-');
  const base = lower.split('-')[0];
  return (
    site.languages.find((l) => l.toLowerCase() === lower) ??
    site.languages.find((l) => l.toLowerCase() === base) ??
    // Same language, another region: "es-UY" → "es-ES" on cookidoo.es, "zh-CN" → "zh-Hans".
    site.languages.find((l) => l.toLowerCase().split('-')[0] === base) ??
    site.defaultLanguage
  );
}

/**
 * The best localization for an account or a device, for any country in the world; it never
 * throws. The country's own Cookidoo site when COUNTRIES has it, otherwise
 * https://cookidoo.international. The language is `language` when the site serves it, else the
 * same language for another region ("es-UY" → "es"), else the site's default.
 *
 * Typical use: `resolveLocalization({ country: account.country, language: account.locale })`
 * after `getAccount()`. Logins are global (one Vorwerk CIAM), so the same tokens work with the
 * new localization; au, ca, mx and us keep their data on their own sites, so accounts from
 * those countries should use theirs.
 */
export function resolveLocalization(input: { country?: string | null; language?: string | null }): Localization {
  const country = (input.country ?? '').trim().toLowerCase();
  const known = Object.hasOwn(COUNTRIES, country) ? COUNTRIES[country as CountryCode] : undefined;
  const site = known ?? INTERNATIONAL;
  // The login accepts any market and shows the same page (checked 2026-12-20), so a country
  // without its own entry keeps its code, like the international ones (ar, cl…); only
  // something that isn't a country code falls back to Uruguay, which uses the same site.
  const countryCode = known || /^[a-z]{2}$/.test(country) ? country : 'uy';
  return { countryCode, language: pickLanguage(site, input.language), apiEndpoint: site.apiEndpoint };
}

/**
 * Cloudflare sits in front of the login and discovery endpoints; a browser
 * User-Agent reduces 403s (see cookidoo-api issue #230).
 */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
