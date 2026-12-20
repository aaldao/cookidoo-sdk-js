// Countries and languages: the SDK must serve accounts from anywhere.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { memoryTokenStore } from '../src/auth.ts';
import { Cookidoo } from '../src/client.ts';
import { COUNTRIES, isTrustedAuthUrl, localizationFor, resolveLocalization, URUGUAY } from '../src/config.ts';
import { RecipeValidationError } from '../src/errors.ts';
import { buildCustomRecipePayload, instructionsToJson, MAX_RECIPE_NAME_LENGTH } from '../src/recipes.ts';
import { formatNumber, normalizeName, sumAmounts, unifyIngredients } from '../src/shopping.ts';
import type { ShoppingItem } from '../src/types.ts';

// ---------------------------------------------------------------------------
// resolveLocalization

test('resolveLocalization: a country with its own site, in the account language or the closest one', () => {
  assert.deepEqual(resolveLocalization({ country: 'ES', language: 'es-ES' }), localizationFor('es'));
  assert.deepEqual(resolveLocalization({ country: 'es', language: 'es-UY' }), localizationFor('es', 'es-ES'));
  assert.deepEqual(resolveLocalization({ country: 'CH', language: 'fr' }), localizationFor('ch', 'fr-CH'));
  assert.deepEqual(resolveLocalization({ country: 'be', language: 'de_BE' }), localizationFor('be', 'de-BE'));
  assert.deepEqual(resolveLocalization({ country: 'US', language: 'es-US' }), localizationFor('us'));
  assert.deepEqual(resolveLocalization({ country: 'UY', language: 'es-UY' }), URUGUAY);
});

test('resolveLocalization: international countries get the international site in their language', () => {
  assert.deepEqual(resolveLocalization({ country: 'AR', language: 'es-AR' }), localizationFor('ar'));
  assert.deepEqual(resolveLocalization({ country: 'br', language: 'pt-PT' }), localizationFor('br', 'pt-BR'));
  assert.deepEqual(resolveLocalization({ country: 'vn', language: 'vi-VN' }), localizationFor('vn'));
  assert.equal(resolveLocalization({ country: 'sg', language: 'zh-CN' }).language, 'zh-Hans');
});

test('resolveLocalization never throws: unknown countries and languages land on cookidoo.international', () => {
  assert.deepEqual(resolveLocalization({ country: 'JP', language: 'ja-JP' }), {
    countryCode: 'jp',
    language: 'en',
    apiEndpoint: 'https://cookidoo.international',
  });
  assert.equal(resolveLocalization({ country: 'EC', language: 'es-EC' }).language, 'es');
  assert.equal(resolveLocalization({ country: 'KR', language: 'ko' }).countryCode, 'kr');
  assert.deepEqual(resolveLocalization({}), { countryCode: 'uy', language: 'en', apiEndpoint: 'https://cookidoo.international' });
  assert.equal(resolveLocalization({ country: 'not a country', language: null }).countryCode, 'uy');
  assert.equal(resolveLocalization({ country: '__proto__' }).apiEndpoint, 'https://cookidoo.international');
});

test('every country in COUNTRIES resolves to itself, and works with the client', () => {
  for (const [cc, site] of Object.entries(COUNTRIES)) {
    const loc = resolveLocalization({ country: cc.toUpperCase(), language: site.defaultLanguage });
    assert.deepEqual(loc, { countryCode: cc, language: site.defaultLanguage, apiEndpoint: site.apiEndpoint });
    assert.doesNotThrow(() => new Cookidoo({ localization: loc, tokenStore: memoryTokenStore() }));
  }
});

test('auth URLs: only https on Vorwerk login domain', () => {
  assert.ok(isTrustedAuthUrl('https://ciam.prod.cookidoo.vorwerk-digital.com/token-srv/token'));
  assert.ok(isTrustedAuthUrl('https://other.vorwerk-digital.com/x'));
  for (const bad of ['http://ciam.prod.cookidoo.vorwerk-digital.com/t', 'https://vorwerk-digital.com.evil.example/t', 'https://evilvorwerk-digital.com/t', 'https://user@evil.example/t', '/token']) {
    assert.equal(isTrustedAuthUrl(bad), false, bad);
  }
});

// ---------------------------------------------------------------------------
// Recipe names: Cookidoo's 120-character limit, counted as it counts them

const base = {
  ingredients: [],
  instructions: [],
  servingSize: 1,
  activeTime: 60,
  totalTime: 60,
  tools: ['TM7'],
  unitText: 'portion',
  image: null,
  imageOwnedByUser: false,
  hints: [],
  workStatus: 'PRIVATE',
  requiresAnnotationsCheck: false,
};

test('a name over 120 characters is refused locally, before Cookidoo answers 400', async () => {
  assert.equal(MAX_RECIPE_NAME_LENGTH, 120);
  assert.throws(() => buildCustomRecipePayload({ ...base, name: 'x'.repeat(121) }), /at most 120 characters/);
  assert.doesNotThrow(() => buildCustomRecipePayload({ ...base, name: 'x'.repeat(120) }));
  // Characters, not UTF-16 units: 120 emoji or CJK extension characters are fine.
  assert.doesNotThrow(() => buildCustomRecipePayload({ ...base, name: '🍅'.repeat(120) }));
  assert.doesNotThrow(() => buildCustomRecipePayload({ ...base, name: '𠮷'.repeat(120) }));
  assert.throws(() => buildCustomRecipePayload({ ...base, name: '🍅'.repeat(121) }), RecipeValidationError);

  let requests = 0;
  const fetch = (() => {
    requests++;
    return Promise.resolve(new Response('', { status: 404 }));
  }) as typeof globalThis.fetch;
  const c = new Cookidoo({ localization: URUGUAY, fetch, tokenStore: memoryTokenStore() });
  await assert.rejects(
    c.createCustomRecipe({ name: 'x'.repeat(121), ingredients: [], instructions: [], servingSize: 1, totalTime: 60, activeTime: 60 }),
    RecipeValidationError,
  );
  assert.equal(requests, 0);
});

test('annotation positions are in UTF-16 units, like the JavaScript editor that reads them', () => {
  const text = '🍅 Picar 5 seg/vel 5';
  const [step] = instructionsToJson([{ text, annotations: [{ type: 'TTS', slot: '5 seg/vel 5', time: 5, speed: '5' }] }], []);
  const [a] = step.annotations as { position: { offset: number; length: number } }[];
  assert.equal(text.slice(a.position.offset, a.position.offset + a.position.length), '5 seg/vel 5');
});

// ---------------------------------------------------------------------------
// Shopping helpers in other languages

test('Vietnamese keeps its tones when merging items ("bò" beef ≠ "bó" bunch); other languages fold accents', () => {
  assert.notEqual(normalizeName('bò', { locale: 'vi' }), normalizeName('bó', { locale: 'vi' }));
  assert.equal(normalizeName('Thịt bò', { locale: 'vi-VN' }), normalizeName('thịt bò', { locale: 'vi-VN' }));
  assert.equal(normalizeName('Azúcar'), normalizeName('azucar'));
  assert.equal(normalizeName('Azúcar', { locale: 'es' }), 'sugar');
  // Default unchanged: without a locale, accents are folded as before.
  assert.equal(normalizeName('bò'), normalizeName('bó'));
});

test('quantities in the locale format only when asked; plain by default', () => {
  assert.equal(formatNumber(0.5), '0.5');
  assert.equal(formatNumber(0.5, 'es'), '0,5');
  assert.equal(formatNumber(1234.567, 'de-DE'), '1234,57');
  assert.equal(formatNumber(2.5, 'not-a-locale-%%'), '2.5');
  const items = [
    { amount: { min: 0.25, max: 0.25 }, unit: 'kg' },
    { amount: { min: 0.25, max: 0.25 }, unit: 'kg' },
  ];
  assert.equal(sumAmounts(items), '0.5 kg');
  assert.equal(sumAmounts(items, { locale: 'es' }), '0.5 kg');
  assert.equal(sumAmounts(items, { locale: 'es', formatNumbers: true }), '0,5 kg');
});

test('unifyIngredients takes the same options', () => {
  const item = (id: string, name: string): ShoppingItem => ({ id, name, detail: '', isOwned: false, amount: { min: 1, max: 1 }, unit: '' });
  const rows = unifyIngredients([item('1', 'bò'), item('2', 'bó'), item('3', 'bò')], { locale: 'vi' });
  assert.deepEqual(rows.map((r) => r.ids), [['1', '3'], ['2']]);
});
