// Guards for where the SDK runs: React Native/Hermes as well as Node, and apps built on 0.6.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import * as sdk from '../src/index.ts';

const SRC = join(import.meta.dirname, '../src');
const FILES = readdirSync(SRC).filter((f) => f.endsWith('.ts'));

// Built from pieces so this file doesn't flag itself. Jest/Node won't catch these: the app
// runs on Hermes (`matchAll` without `groups` crashes there with every Node test green),
// and React Native's URL, URLSearchParams and Response are partial.
const OPEN = '\\(\\?<';
const FORBIDDEN: [string, RegExp][] = [
  ['named capture group (Hermes)', new RegExp(OPEN + '[A-Za-z]')],
  ['lookbehind (Hermes)', new RegExp(OPEN + '[=!]')],
  ['Unicode property escape (Hermes)', new RegExp('\\\\[pP]' + '\\{')],
  // `[^.]` so a spread of a variable called groups (`[...groups]`) isn't taken for `.groups`.
  ['match groups (Hermes)', new RegExp('[^.]\\.groups' + '\\b')],
  ['matchAll (Hermes)', new RegExp('\\bmatchAll' + '\\(')],
  ['new URL (React Native has no pathname/origin)', new RegExp('new ' + 'URL\\(')],
  ['URLSearchParams (React Native has no get)', new RegExp('URLSearch' + 'Params')],
  ['AbortSignal.timeout (missing in React Native)', new RegExp('AbortSignal\\.' + 'timeout')],
  ['Response.json() static (missing in React Native)', new RegExp('Response\\.' + 'json\\(')],
  ['structuredClone (missing in older Hermes)', new RegExp('structured' + 'Clone\\(')],
  ['Node built-in import', new RegExp("from '" + "node:")],
  ['Buffer (Node only)', new RegExp('\\bBuf' + 'fer\\.')],
];

test('finds the sources to check', () => {
  assert.ok(FILES.length >= 10);
});

for (const file of FILES) {
  test(`${file} only uses what Hermes and React Native support`, () => {
    const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
    const problems = FORBIDDEN.flatMap(([what, re]) =>
      lines.flatMap((line, i) => (re.test(line) && !/^\s*(\/\*|\*|\/\/)/.test(line) ? [`${file}:${String(i + 1)} ${what}`] : [])),
    );
    assert.deepEqual(problems, []);
  });
}

test('every runtime export of 0.6.2 is still there', () => {
  const v062 = [
    'AuthRequiredError', 'COUNTRIES', 'Cookidoo', 'CookidooHttpError', 'DEFAULT_USER_AGENT',
    'IncompleteCustomRecipeError', 'MAX_IMAGE_BYTES', 'MAX_YIELD', 'OAUTH_REDIRECT_URI',
    'RecipeValidationError', 'URUGUAY', 'YIELD_UNITS', 'base64url', 'cleanIngredientName',
    'formatNumber', 'ingredientsByRecipe', 'isExpiring', 'itemRow', 'localizationFor',
    'memoryTokenStore', 'normalizeHref', 'normalizeName', 'parseRedirect', 'pendingFirst',
    'sumAmounts', 'unifyIngredients', 'webCrypto',
  ];
  const exported = new Set(Object.keys(sdk));
  assert.deepEqual(v062.filter((name) => !exported.has(name)), []);
});

test('error classes keep their names and hierarchy (minifiers rename classes)', () => {
  const http = new sdk.NotFoundError('GET x', 410, '');
  assert.equal(http.name, 'NotFoundError');
  assert.ok(http instanceof sdk.CookidooHttpError && http instanceof sdk.CookidooError && http instanceof Error);
  for (const [E, name] of [
    [sdk.AuthRequiredError, 'AuthRequiredError'],
    [sdk.UnexpectedResponseError, 'UnexpectedResponseError'],
    [sdk.LoginError, 'LoginError'],
  ] as const) {
    const e = new E('m');
    assert.equal(e.name, name);
    assert.ok(e instanceof sdk.CookidooError);
  }
  const timeout = new sdk.RequestTimeoutError('https://x', 5);
  assert.ok(timeout instanceof TypeError, 'a timeout reads as a network failure');
  assert.ok(!(new sdk.RecipeValidationError('m') instanceof TypeError), 'validation is not a network failure');
  assert.ok(new sdk.IncompleteCustomRecipeError('id', new sdk.AuthRequiredError()).cause instanceof sdk.AuthRequiredError);
  // Vorwerk's login server isn't Cookidoo: its 403/404 must not read as "no subscription"/"not found".
  const auth = new sdk.AuthServerError('POST token endpoint (refresh_token)', 403, '<html>');
  assert.ok(auth instanceof sdk.CookidooError && !(auth instanceof sdk.CookidooHttpError) && !(auth instanceof TypeError));
  assert.equal(auth.name, 'AuthServerError');
  const net = new sdk.NetworkError('https://x', new Error('fetch failed'));
  assert.ok(net instanceof TypeError && !(net instanceof sdk.CookidooError), 'a network failure reads as one');
  assert.equal(net.name, 'NetworkError');
  assert.equal((net.cause as Error).message, 'fetch failed');
});
