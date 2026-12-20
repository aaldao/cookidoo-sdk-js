import assert from 'node:assert/strict';
import { test } from 'node:test';

import { memoryTokenStore } from '../src/auth.ts';
import { Cookidoo } from '../src/client.ts';
import { URUGUAY } from '../src/config.ts';
import { fill, normalizeHref, RELS } from '../src/endpoints.ts';
import { RecipeValidationError } from '../src/errors.ts';
import { originOf } from '../src/url.ts';

/** The links each service published on cookidoo.international on 2026-12-20 (same on every site). */
const LIVE: Record<string, Record<string, string>> = {
  'community/profile': { 'community-profile:user-private-profile': '/community/profile/{lang}' },
  ownership: { 'ownership:subscriptions': '/ownership/subscriptions' },
  shopping: {
    'pantry:home': '/shopping/{lang}{?excludeComponent}',
    'pantry:edit-ingredients-ownership': '/shopping/{lang}/owned-ingredients/ownership/edit',
    'pantry:add-additional-items-v2': '/shopping/{lang}/additional-items/add',
    'pantry:edit-additional-items': '/shopping/{lang}/additional-items/edit',
    'pantry:edit-additional-items-ownership': '/shopping/{lang}/additional-items/ownership/edit',
    'pantry:remove-additional-items': '/shopping/{lang}/additional-items/remove',
  },
  planning: {
    'planning:api-my-week-enhanced-from-date': '/planning/{lang}/api/my-week-enhanced/{dayKey}',
    'planning:api-my-day': '/planning/{lang}/api/my-day',
    'planning:api-my-day-recipes': '/planning/{lang}/api/my-day/{dayKey}/recipes/{recipeId}',
  },
  'recipes/recipe': { 'recipe:details': '/recipes/recipe{/lang}/{id}' },
  'created-recipes': {
    'customer-recipes:recipe-create': '/created-recipes/{lang}',
    'customer-recipes:recipe-details': '/created-recipes/{lang}/{id}',
  },
};

const SITE = 'https://cookidoo.international';
const tokens = () => memoryTokenStore({ accessToken: 't', refreshToken: 'r', expiresAt: Date.now() / 1000 + 9999 });

function liveFetch(serviceStatus: (service: string) => number = () => 200) {
  const urls: string[] = [];
  const answer = (input: string | URL): Response => {
    const url = String(input);
    urls.push(url);
    const m = /^https:\/\/cookidoo\.international\/(.+)\/\.well-known\/home$/.exec(url);
    if (m) {
      const status = serviceStatus(m[1]);
      if (status !== 200) return new Response('', { status });
      const links = Object.fromEntries(Object.entries(LIVE[m[1]] ?? {}).map(([rel, path]) => [rel, { href: `${SITE}${path}` }]));
      return new Response(JSON.stringify({ _links: links }), { status: 200 });
    }
    return new Response(JSON.stringify({ recipes: [], customerRecipes: [], additionalItems: [] }), { status: 200 });
  };
  const fetch = ((input: string | URL) => Promise.resolve(answer(input))) as typeof globalThis.fetch;
  return { fetch, urls };
}

test("every endpoint resolves from Cookidoo's live links, without falling back", async () => {
  const { fetch } = liveFetch();
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: tokens() });
  await c.getShoppingList();
  assert.deepEqual(c.fallbackEndpoints, []);
  assert.equal(c.usedFallbackPaths, false);
});

test('the live links normalize to the known paths', () => {
  for (const { service, rel, fallback } of Object.values(RELS)) {
    assert.equal(normalizeHref(`${SITE}${LIVE[service][rel]}`, fallback), fallback, rel);
  }
});

test('normalizeHref never keeps a host, whatever its spelling', () => {
  for (const href of ['https://evil.example/x/{lang}', 'HTTPS://EVIL.EXAMPLE/x/{lang}', 'ftp://evil.example/x/{lang}', '//evil.example/x/{lang}']) {
    const out = normalizeHref(href, 'x/{language}');
    assert.ok(out !== null, href);
    assert.ok(!out.includes('://'), href);
    // Whatever is left is a path on the site: the request stays on the site's origin.
    assert.equal(originOf(`${SITE}/${out}`), SITE, href);
  }
});

test('fill refuses ids that are not one path segment ("", ".", ".."), and encodes the rest', () => {
  for (const bad of ['', ' ', '.', '..']) {
    assert.throws(() => fill('created-recipes/{language}/{id}', { language: 'es', id: bad }), RecipeValidationError, JSON.stringify(bad));
  }
  assert.equal(fill('created-recipes/{language}/{id}', { language: 'es', id: '../../shopping' }), 'created-recipes/es/..%2F..%2Fshopping');
  assert.throws(() => fill('x/{id}', {}), /Missing variable id/);
});

test('removeCustomRecipe("..") is refused before any request, instead of deleting the list', async () => {
  const { fetch, urls } = liveFetch();
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: tokens() });
  for (const id of ['..', '.', '']) {
    await assert.rejects(c.removeCustomRecipe(id), RecipeValidationError);
    await assert.rejects(c.getCustomRecipe(id), RecipeValidationError);
  }
  await assert.rejects(c.removeCustomRecipeFromDay('..'), RecipeValidationError);
  assert.ok(!urls.some((u) => !u.endsWith('.well-known/home')), 'nothing but discovery was requested');
});

test('offline, discovery stops at the first network error instead of waiting out every service', async () => {
  let fetches = 0;
  const fetch = (() => {
    fetches++;
    return Promise.reject(new TypeError('Network request failed'));
  }) as typeof globalThis.fetch;
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: tokens() });
  await assert.rejects(c.getShoppingList(), TypeError);
  assert.equal(fetches, 2, 'one discovery request, then the API call');
});

test('a retried discovery keeps the paths found before for services it could not read', async () => {
  let now = 0;
  let offline = false;
  const { fetch: live } = liveFetch((service) => (service === 'planning' ? 503 : 200));
  const fetch = ((input: string | URL, init?: RequestInit) =>
    offline && String(input).endsWith('.well-known/home') ? Promise.reject(new TypeError('offline')) : live(input, init)) as typeof globalThis.fetch;
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: tokens(), now: () => now });
  await c.getShoppingList();
  assert.ok(!c.fallbackEndpoints.includes('pantryHome'));
  offline = true;
  now += 6 * 60_000;
  await c.getShoppingList(); // retried while offline: shopping's discovered path is kept
  assert.ok(!c.fallbackEndpoints.includes('pantryHome'));
  assert.ok(c.fallbackEndpoints.includes('myWeek'));
});

test('a discovery that failed (5xx/offline) is tried again later; a 404 is final', async () => {
  let now = 0;
  let failing = true;
  const { fetch, urls } = liveFetch((service) => (service === 'planning' && failing ? 503 : 200));
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: tokens(), now: () => now });
  const discoveries = () => urls.filter((u) => u.endsWith('.well-known/home')).length;

  await c.getShoppingList();
  assert.equal(discoveries(), 6);
  assert.deepEqual([...c.fallbackEndpoints].sort(), ['myDay', 'myDayRecipe', 'myWeek']);

  now += 60_000;
  await c.getShoppingList();
  assert.equal(discoveries(), 6, 'not before 5 minutes');

  failing = false;
  now += 5 * 60_000;
  await c.getShoppingList();
  assert.equal(discoveries(), 12, 'tried again');
  assert.deepEqual(c.fallbackEndpoints, []);

  now += 60 * 60_000;
  await c.getShoppingList();
  assert.equal(discoveries(), 12, 'a complete discovery is kept');
});
