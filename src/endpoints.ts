/**
 * Endpoint discovery: each Cookidoo service publishes its links in `.well-known/home` (HAL),
 * like well_known.py in cookidoo-api. Discovered paths win over the known ones, so a moved
 * endpoint keeps working without a release.
 */

import { RecipeValidationError } from './errors.ts';

export const RELS = {
  userProfile: {
    service: 'community/profile',
    rel: 'community-profile:user-private-profile',
    fallback: 'community/profile/{language}',
  },
  subscriptions: {
    service: 'ownership',
    rel: 'ownership:subscriptions',
    fallback: 'ownership/subscriptions',
  },
  pantryHome: { service: 'shopping', rel: 'pantry:home', fallback: 'shopping/{language}' },
  // The enhanced week names the user's own recipes too; the plain one only lists their ids.
  myWeek: {
    service: 'planning',
    rel: 'planning:api-my-week-enhanced-from-date',
    fallback: 'planning/{language}/api/my-week-enhanced/{day}',
  },
  myDay: { service: 'planning', rel: 'planning:api-my-day', fallback: 'planning/{language}/api/my-day' },
  myDayRecipe: {
    service: 'planning',
    rel: 'planning:api-my-day-recipes',
    fallback: 'planning/{language}/api/my-day/{day}/recipes/{id}',
  },
  ingredientsOwnership: {
    service: 'shopping',
    rel: 'pantry:edit-ingredients-ownership',
    fallback: 'shopping/{language}/owned-ingredients/ownership/edit',
  },
  additionalAdd: {
    service: 'shopping',
    rel: 'pantry:add-additional-items-v2',
    fallback: 'shopping/{language}/additional-items/add',
  },
  additionalEdit: {
    service: 'shopping',
    rel: 'pantry:edit-additional-items',
    fallback: 'shopping/{language}/additional-items/edit',
  },
  additionalOwnership: {
    service: 'shopping',
    rel: 'pantry:edit-additional-items-ownership',
    fallback: 'shopping/{language}/additional-items/ownership/edit',
  },
  additionalRemove: {
    service: 'shopping',
    rel: 'pantry:remove-additional-items',
    fallback: 'shopping/{language}/additional-items/remove',
  },
  recipeDetails: {
    service: 'recipes/recipe',
    rel: 'recipe:details',
    fallback: 'recipes/recipe/{language}/{id}',
  },
  customRecipes: {
    service: 'created-recipes',
    rel: 'customer-recipes:recipe-create',
    fallback: 'created-recipes/{language}',
  },
  customRecipe: {
    service: 'created-recipes',
    rel: 'customer-recipes:recipe-details',
    fallback: 'created-recipes/{language}/{id}',
  },
} as const;

export type Endpoint = keyof typeof RELS;
export type Endpoints = Record<Endpoint, string>;

/**
 * Cookidoo's token names, mapped to the names of ours they may stand for. A known token must
 * line up with one of them; an unknown one is substituted by position (same rules as
 * well_known.py in cookidoo-api). Live names checked on 2026-12-20: lang, dayKey, recipeId, id.
 */
const TOKEN_ALIASES: Record<string, string[]> = {
  lang: ['language', 'locale'],
  id: ['id'],
  dayKey: ['day'],
  recipeId: ['id', 'recipe'],
};
const TOKEN_RE = /\{(\/?)([A-Za-z0-9_]+)\}/g;

/** Variable names in a template, in order. A plain exec loop: Hermes mishandles matchAll. */
function tokenNames(template: string): string[] {
  const re = new RegExp(TOKEN_RE.source, 'g');
  const names: string[] = [];
  for (let m = re.exec(template); m !== null; m = re.exec(template)) names.push(m[2]);
  return names;
}

/**
 * Turns a discovered HAL href into our template `shape`: keeps the live path segments, drops
 * the host and {?query}, and uses our variable names. Returns null if the variables don't line
 * up with the shape. The host is always dropped, so a discovered link can never send a request
 * (or the token) to another server.
 */
export function normalizeHref(href: string, shape: string): string | null {
  const path = href.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '').replace(/\{[?&].*$/, '');
  const ours = tokenNames(shape);
  const theirs = tokenNames(path);
  if (ours.length !== theirs.length) return null;
  if (theirs.some((name, i) => Object.hasOwn(TOKEN_ALIASES, name) && !TOKEN_ALIASES[name].includes(ours[i]))) {
    return null;
  }
  let i = 0;
  const out = path.replace(TOKEN_RE, (_m, slash: string) => `${slash}{${ours[i++]}}`).replace(/^\/+/, '');
  // What's left must be a plain path on the site: not another absolute URL in disguise
  // ("/https://evil.example\\@site/…"), and nothing URL parsers read differently.
  // eslint-disable-next-line no-control-regex -- control characters are exactly what's refused
  if (/^[a-z][a-z0-9+.-]*:/i.test(out) || /[\\\s\u0000-\u001f\u007f]/.test(out)) return null;
  return out;
}

/**
 * Fills a template's variables, each one URL-encoded as a single path segment. Values that
 * would not stay one segment once encoded ("", "." and "..", which a URL resolves as a
 * relative path) are refused: `removeCustomRecipe('..')` must not become a DELETE of the list.
 */
export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_m, name: string) => {
    if (!Object.hasOwn(vars, name)) throw new Error(`Missing variable ${name} in ${template}`);
    const value = vars[name];
    if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..') {
      throw new RecipeValidationError(`Invalid ${name}: ${JSON.stringify(value)}.`);
    }
    return encodeURIComponent(value);
  });
}

export type Discovery = {
  paths: Endpoints;
  /** Endpoints that weren't discovered and use their known path. */
  fallbacks: Endpoint[];
  /**
   * False if some service's links couldn't be read (network error, 5xx, not JSON), as opposed
   * to not being published: worth trying again later.
   */
  complete: boolean;
};

type HalLink = { href?: unknown };

/**
 * Reads each service's `.well-known/home` (they're public: no token is sent) and resolves every
 * endpoint. Never throws. Requests go one at a time through `fetchFn`.
 *
 * - A service that doesn't publish a link (404, or no such rel) gets the known path.
 * - A service that couldn't be read (network error, timeout, 5xx, not JSON) keeps the path
 *   `previous` discovered for it, or gets the known one, and the result is not `complete`.
 * - After a network error or a timeout the remaining services aren't tried: offline, each
 *   would wait for its own timeout while the request queue waits behind them.
 */
export async function discoverEndpoints(
  fetchFn: typeof fetch,
  baseUrl: string,
  userAgent: string,
  previous: Discovery | null = null,
): Promise<Discovery> {
  const paths = {} as Endpoints;
  const fallbacks: Endpoint[] = [];
  let complete = true;
  let offline = false;
  // null: read, no links. undefined: couldn't be read.
  const docs = new Map<string, Record<string, unknown> | null | undefined>();
  for (const key of Object.keys(RELS) as Endpoint[]) {
    const { service, rel, fallback } = RELS[key];
    if (!docs.has(service)) {
      let doc: Record<string, unknown> | null | undefined = undefined;
      if (!offline) {
        try {
          const r = await fetchFn(`${baseUrl}/${service}/.well-known/home`, {
            headers: { Accept: 'application/json', 'User-Agent': userAgent },
          });
          const text = await r.text();
          if (r.ok) {
            const parsed: unknown = JSON.parse(text);
            doc = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
          } else if (r.status < 500 && r.status !== 429) {
            doc = null;
          }
        } catch (e) {
          if (e instanceof TypeError) offline = true; // fetch's network errors and timeouts
        }
      }
      if (doc === undefined) complete = false;
      docs.set(service, doc);
    }
    const doc = docs.get(service);
    if (doc === undefined && previous && !previous.fallbacks.includes(key)) {
      paths[key] = previous.paths[key];
      continue;
    }
    const links = (doc ? doc._links : undefined) as Record<string, unknown> | undefined;
    // HAL allows either a single link or a list of links per rel.
    const raw = links?.[rel] as HalLink | HalLink[] | undefined;
    const href = (Array.isArray(raw) ? raw[0] : raw)?.href;
    const normalized = typeof href === 'string' ? normalizeHref(href, fallback) : null;
    if (normalized) {
      paths[key] = normalized;
    } else {
      paths[key] = fallback;
      fallbacks.push(key);
    }
  }
  return { paths, fallbacks, complete };
}
