# cookidoo-sdk-js

An **unofficial** JavaScript/TypeScript client for Cookidoo. The same code runs on **Node** and **React Native/Expo** (Expo Go included), with no runtime dependencies and no Node built-ins. Everything platform-specific (where tokens are stored, crypto, `fetch`) is passed in as an adapter.

> **What about the browser?** Not from a web page. The login ends in a redirect to `com.vorwerk.cookidoo://`, which a web page can't capture, and the API isn't meant to be called cross-origin (CORS). For a web app, run this client on your server.

> **What about [`cookidoo-api-js`](https://www.npmjs.com/package/cookidoo-api-js)?** It's a different port of cookidoo-api by another author. It covers more endpoints, but it imports Node's `crypto` and `fs`, so it doesn't run on React Native. If you only target Node, check it out too.

- OAuth 2 login with PKCE against Vorwerk's real login page. Your code never sees the password.
- Automatic token refresh, one at a time, because the server rotates the refresh token. `logout()` also revokes the session on Vorwerk's side.
- Typed errors (`NotFoundError`, `ForbiddenError`, `AuthRequiredError`…), a timeout on every request, and the token only ever sent over HTTPS to Cookidoo and Vorwerk's login domain (see [Errors](#errors) and [Security](#security)).
- Works for accounts from any country: `resolveLocalization` picks the right site and language from the account.
- Reads the user's account (email, name, country), community profile and subscription, the shopping list and the weekly meal plan, and plans your own recipes for a day ("Cook today").
- Writes to the shopping list: check/uncheck ingredients and additional items, and add, rename or remove additional items.
- **My recipes:** list, read, create, copy from a Cookidoo recipe, update and delete your own recipes, including Thermomix settings (time/temperature/speed, guided modes) linked to the step text, and upload their photos.
- Shopping list helpers: a unified view that merges ingredients across recipes (ES/PT/EN synonyms, quantities added up per unit), a by-recipe view, and unchecked-first ordering.

> [!WARNING]
> **Unofficial.** This project is not affiliated with, endorsed by, or maintained by Vorwerk. Cookidoo® and Thermomix® are trademarks of Vorwerk. It uses a private API that may change or stop working without notice, and it identifies itself with the official Android app's `client_id`. Use it only with your own account, at your own risk, and respect Cookidoo's terms of service.

## Installation

```bash
npm install cookidoo-sdk-js
```

The package ships compiled JavaScript and type definitions, and has no runtime dependencies.

## Quick start (Node 22.18+)

```ts
import { Cookidoo, URUGUAY } from 'cookidoo-sdk-js';

const cookidoo = new Cookidoo({ localization: URUGUAY, tokenStore: myStore });

const list = await cookidoo.getShoppingList();
await cookidoo.setIngredientsOwned([{ id: list.ingredients[0].id, isOwned: true }]);
const [bread] = await cookidoo.addAdditionalItems(['bread']);
await cookidoo.removeAdditionalItems([bread.id]);
```

There's a complete command-line example in [`examples/cli.ts`](examples/cli.ts):

```bash
npm install
node examples/cli.ts login   # walks you through logging in with your browser
node examples/cli.ts list
node examples/cli.ts week
node examples/cli.ts recipes
node examples/cli.ts create-recipe examples/recipe.json
node examples/cli.ts upload-image <recipeId> photo.jpg
```

Tokens are stored in `.cookidoo-tokens.json`, readable only by your user and ignored by git. The refresh token grants access to your account, so don't share it.

## Login

Vorwerk only accepts the official app's redirect URI (`com.vorwerk.cookidoo://code-grant`), so the flow is:

1. `const pending = await cookidoo.startLogin()` returns the Vorwerk login URL.
2. Open that URL in a WebView or browser, and the user logs in there.
3. Vorwerk redirects to `com.vorwerk.cookidoo://code-grant?code=…&state=…`. Intercept that URL instead of opening it.
4. `await cookidoo.finishLogin(pending, redirectUrl)` exchanges the code for tokens and saves them to the `tokenStore`.

If a request throws `AuthRequiredError`, the session has expired and the user has to log in again. `finishLogin` throws `LoginError` for a redirect it can't use (another URL, a state mismatch, or an error from Vorwerk). See [Errors](#errors) for the rest.

`logout()` forgets the tokens and resolves right away; it also asks Vorwerk to revoke the refresh token, in the background and best effort (failures are ignored). `logout({ revoke: false })` only forgets them locally. A request still in flight from the old session can't bring it back or touch the next one.

## Expo / React Native

React Native doesn't ship WebCrypto, so you pass an adapter backed by `expo-crypto`. Tokens go to the Keychain/Keystore via `expo-secure-store`:

```bash
npx expo install expo-crypto expo-secure-store react-native-webview
```

```ts
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { Cookidoo, URUGUAY, type TokenStore } from 'cookidoo-sdk-js';

const KEY = 'cookidoo.tokens.v1';
const OPTS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

const tokenStore: TokenStore = {
  load: async () => {
    const raw = await SecureStore.getItemAsync(KEY, OPTS);
    return raw ? JSON.parse(raw) : null;
  },
  save: (t) => SecureStore.setItemAsync(KEY, JSON.stringify(t), OPTS),
  clear: () => SecureStore.deleteItemAsync(KEY, OPTS),
};

export const cookidoo = new Cookidoo({
  localization: URUGUAY,
  tokenStore,
  crypto: {
    randomBytes: (n) => Crypto.getRandomBytes(n),
    sha256: async (d) => new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, d)),
  },
});
```

For the login, use a WebView that intercepts the redirect:

```tsx
import { OAUTH_REDIRECT_URI } from 'cookidoo-sdk-js';

<WebView
  source={{ uri: pending.url }}
  incognito
  // The scheme must be whitelisted; otherwise react-native-webview hands it to
  // Linking.openURL and the official Cookidoo app opens instead.
  originWhitelist={['https://*', 'http://*', 'com.vorwerk.cookidoo://*']}
  onShouldStartLoadWithRequest={(req) => {
    if (req.url.startsWith(OAUTH_REDIRECT_URI)) {
      cookidoo.finishLogin(pending, req.url).then(onDone, onError);
      return false;
    }
    return true;
  }}
/>
```

This works in Expo Go (SDK 57).

## API

| Method | What it does |
|---|---|
| `startLogin()` / `finishLogin(pending, url)` | Login (see above) |
| `isLoggedIn()` / `logout(options?)` | Session status; logout forgets the tokens and revokes them on Vorwerk's side |
| `getAccount()` | The Vorwerk account (OIDC userinfo): `{ id, email, emailVerified, name, givenName, familyName, username, picture, locale, country, createdAt }` |
| `getUserInfo()` | The Cookidoo community profile: `{ id, username, description, picture, isPublic }` |
| `getSubscription()` | The active subscription (`{ active, status, type, level, source, startDate, expires, … }`), or `null` |
| `getShoppingList()` | `{ recipes, ingredients, additional }` |
| `getWeek(day?)` | Meal plan for the week containing `day`: Cookidoo's recipes and your own (`custom: true`) |
| `addCustomRecipesToDay(ids, day?)` / `removeCustomRecipeFromDay(id, day?)` | Plans recipes from "My recipes" for a day, or takes one off; today by default (Cookidoo's "Cook today") |
| `setIngredientsOwned(changes)` | Checks/unchecks ingredients in a single POST |
| `setAdditionalOwned(changes)` | Checks/unchecks additional items in a single POST |
| `addAdditionalItems(names)` | Creates additional items and returns them with their ids |
| `renameAdditionalItem(id, name)` | Renames an additional item |
| `removeAdditionalItems(ids)` | Removes additional items |
| `listCustomRecipes()` / `getCustomRecipe(id)` | Your recipes in "My recipes" (a deleted one throws `NotFoundError`) |
| `createCustomRecipe(recipe)` | Creates a recipe (see below) |
| `copyRecipeToCustom(recipeId, servingSize)` | Copies a Cookidoo recipe (e.g. `"r166987"`) into "My recipes" |
| `updateCustomRecipe(id, changes)` | Updates the given fields; the rest keep their value |
| `uploadCustomRecipeImage(id, image, options?)` | Uploads a JPEG/PNG photo and sets it on one of your recipes (see below) |
| `removeCustomRecipe(id)` | Deletes one of your recipes |

Shopping list helpers: `unifyIngredients`, `ingredientsByRecipe`, `pendingFirst`, `normalizeName`, `cleanIngredientName`, `sumAmounts`. `unifyIngredients`, `normalizeName` and `sumAmounts` take `{ locale, formatNumbers }`: in Vietnamese (`locale: 'vi'`) accents are tones that tell words apart, so they're kept when merging; `formatNumbers: true` writes quantities in the locale's format (`0,5` in Spanish).

### Options

| Option | Default | |
|---|---|---|
| `localization` | (required) | Site, language and market: `localizationFor`, `resolveLocalization` or `URUGUAY` |
| `tokenStore` | in memory | Where tokens are kept (Keychain/Keystore on a phone) |
| `crypto` | WebCrypto | Required on React Native (see above) |
| `fetch` | global `fetch` | |
| `timeoutMs` | 30 000 | A request taking longer, response included, is aborted with `RequestTimeoutError`; `0` turns it off |
| `uploadTimeoutMs` | 120 000 | The same for photo uploads |
| `userAgent` | a mobile browser's | Cloudflare in front of the login is kinder to browsers |

## My recipes

```ts
const recipe = await cookidoo.createCustomRecipe({
  name: 'Bread',
  ingredients: ['500 g flour', '300 g water', '10 g salt'],
  instructions: [
    {
      text: 'Add the flour and water, then knead 3 min.',
      annotations: [
        { type: 'INGREDIENT', slot: 'flour', description: '500 g flour' },
        { type: 'MODE', slot: 'knead 3 min', mode: 'dough', time: 180 },
      ],
    },
    'Let it rise for 1 hour and bake at 220 °C for 30 minutes.',
  ],
  servingSize: 12,
  unitText: 'slice', // one of Cookidoo's own units (YIELD_UNITS): 'portion', 'gram', 'litre'…
  activeTime: 600, // seconds
  totalTime: 6000,
  tools: ['TM6', 'TM7'],
});
```

- **Steps** are plain strings, or objects with `settings` (`time`, `temperature`, `speed`) and `annotations`.
- **Annotations** link a piece of the step's text (`slot`, which must appear in the text verbatim) to an ingredient (`INGREDIENT`, whose `description` must be one of `ingredients`), Thermomix settings (`TTS`: time in seconds, temperature, speed, direction) or a guided mode (`MODE`: dough, browning, steaming…). Annotations this library doesn't model come back as `OTHER` and are preserved when you update the recipe.
- **Yield units are a fixed list** on Cookidoo's side, exported as `YIELD_UNITS`: `portion`, `slice`, `piece`, `gram`, `litre`, `ounce`, `cup`, `glass`, `bottle` and `jar` (the units of Cookidoo's own recipe editor). Free text such as `"loaf"` is rejected with HTTP 400. The amount (`servingSize`) goes in quarters, up to `MAX_YIELD` (9999): a mayonnaise can yield `300` `gram`, a soup `1.5` `litre`.
- **Everything is validated locally** before sending anything; errors are `RecipeValidationError`. Names are at most `MAX_RECIPE_NAME_LENGTH` (120) characters, as Cookidoo counts them (an emoji is one).
- **Creating** creates an empty recipe, waits about 2 s until Cookidoo has it ready, fills it in and reloads it. Cookidoo accepts one section of a recipe per `PATCH` (name, photo, machines, yield, times, ingredients, steps, hints, status, metadata), so filling it in usually takes 5 requests. If filling it in fails, you get an `IncompleteCustomRecipeError` with the `recipeId` of the empty recipe left in your account, so you can retry with `updateCustomRecipe` or delete it.
- **Updating** loads the recipe, sends one `PATCH` per section that changed, and reloads it. Leaving `image` out keeps your photo (and whether you declared you own it); `image` must be a customer-recipe path or filename, not a display URL. To set a new photo, upload it (below).
- **Rate limit:** Cookidoo allows about 10 requests per minute on this service.

[`examples/recipe.json`](examples/recipe.json) is a complete example you can create with the CLI and then delete.

### Photos

`uploadCustomRecipeImage(recipeId, image, options?)` uploads a photo the way the Cookidoo website does, and returns the updated recipe:

1. Cookidoo signs the upload (`POST created-recipes/{lang}/image/signature`).
2. The file goes to Vorwerk's Cloudinary account, without your Cookidoo token.
3. A `PATCH` sets the stored path (`prod/img/customer-recipe/….jpg`) as the recipe's `image`. Cookidoo answers with the recipe; if it doesn't, the recipe is reloaded.

The stored photo is served from `https://ugc.assets.tmecosys.com/image/upload/…`; `image` and `thumbnail` are display URLs at two sizes. Verified against the live API on 2026-10-04.

The photo must be a JPEG or PNG of at most 10 MB (`MAX_IMAGE_BYTES`). It's checked before anything is sent (`RecipeValidationError`), and if the signature or the upload fails, the recipe isn't touched. Cloudinary may store a PNG as a JPEG, and it rejects photos smaller than about 80×80 pixels.

`options.ownedByUser` declares that you own the photo's rights. The website sends `false` for private recipes and asks before sharing a recipe publicly; the default here is `false` too. It comes back as `imageOwnedByUser`, and later `updateCustomRecipe` calls keep both the photo and that flag.

**Node:** pass the bytes.

```ts
import { readFile } from 'node:fs/promises';

const recipe = await cookidoo.uploadCustomRecipeImage(recipeId, {
  data: await readFile('bread.jpg'), // a Uint8Array, an ArrayBuffer or a Blob
  mimeType: 'image/jpeg',
});
console.log(recipe.image); // display URL of the new photo
```

**Expo (SDK 57+):** pass an [`expo-file-system`](https://docs.expo.dev/versions/latest/sdk/filesystem/) `File`. Expo's `fetch` reads it from disk when uploading; it can't upload React Native's `{ uri }` form parts (it throws "Unsupported FormDataPart implementation"). With [`expo-image-picker`](https://docs.expo.dev/versions/latest/sdk/imagepicker/):

```ts
import { File } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';

const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.8 });
if (!picked.canceled) {
  const asset = picked.assets[0];
  if (asset.mimeType !== 'image/jpeg' && asset.mimeType !== 'image/png') {
    throw new Error('Pick a JPEG or PNG photo'); // or convert it first (below)
  }
  const recipe = await cookidoo.uploadCustomRecipeImage(recipeId, {
    data: new File(asset.uri),
    mimeType: asset.mimeType,
  });
}
```

Any object that implements `Blob` without extending the global one (like that `File`) is accepted as `data` and sent as it is; its `size` is checked against the limit.

**React Native without Expo's fetch:** pass the file's `uri` (`{ uri, mimeType, fileName?, size? }`). React Native's own `FormData` and `fetch` upload it straight from disk.

On iOS the picker can return the original HEIC (or AVIF) photo. Convert it to JPEG first, for example with `expo-image-manipulator`, which can also shrink it.

### Localization

**Any country:** after logging in, `resolveLocalization({ country: account.country, language: account.locale })` returns the best localization for the account. It never throws: the country's own site when it has one (in the account's language or the closest one the site serves: `es-UY` → `es-ES` on `cookidoo.es`), otherwise `cookidoo.international`. Logins are global (one Vorwerk CIAM), so create a new `Cookidoo` with it and the same `tokenStore`; no new login is needed. This matters for Australia, Canada, Mexico and the US, whose data lives only on their own sites (below).

```ts
const account = await cookidoo.getAccount();
const mine = new Cookidoo({
  localization: resolveLocalization({ country: account.country, language: account.locale }),
  tokenStore,
  crypto,
});
```

`localizationFor(countryCode, language?)` returns the localization for any of the 54 countries in cookidoo-api's [`localization.json`](https://github.com/miaucl/cookidoo-api/blob/master/cookidoo_api/localization.json). Without `language` it uses the country's default; a language the country's site doesn't serve throws. `COUNTRIES` lists each country's site, languages and default language.

```ts
import { localizationFor } from 'cookidoo-sdk-js';

localizationFor('es');       // https://cookidoo.es, es-ES
localizationFor('ar');       // https://cookidoo.international, es
localizationFor('ch', 'fr-CH');
```

Countries without their own site (most of Latin America, Asia, the Middle East, the Nordics…) share `https://cookidoo.international`, which serves `en`, `fr`, `el`, `hu`, `id`, `pt-BR`, `ro`, `zh-Hans`, `es` and `vi`. `URUGUAY` is `localizationFor('uy')`.

Checked on 2026-09-30:

- Every site and site/language pair answers and endpoint discovery works on all of them.
- An account's shopping list, week plan and "My recipes" work in all 10 languages of `cookidoo.international`.
- The same token also works on every other site, but the data is split in two: the European sites (`.at`, `.be`, `.ch`, `.cz`, `.de`, `.es`, `.fr`, `.co.uk`, `.it`, `.pl`, `.pt`, `.com.tr`) return the same shopping list as `cookidoo.international`, while `cookidoo.com.au`, `cookidoo.ca`, `cookidoo.mx` and `cookidoo.thermomix.com` return an empty one. Use the site of the user's own country, or they won't see their data.

Logging in and using the other countries with an account from that country hasn't been tested.

## Being a good API citizen

This is an unofficial API, so the client is deliberately conservative:

- **One request at a time:** each `Cookidoo` instance queues all its requests, so they never run in parallel.
- **Local validation first:** invalid recipes and photos are rejected before any request is sent.
- **No retry loops:** on a 401 (or Cookidoo's login page instead of JSON) it refreshes once and retries once. A 401 to the fresh token clears the session and throws `AuthRequiredError`; an HTML page even then throws `UnexpectedResponseError` and keeps it. Other errors are never retried, except the wait for a new recipe to be ready. Photo uploads to Cloudinary are never retried.
- **Timeouts:** every request has one (30 s, uploads 120 s), so a request that hangs can't block the queue.
- **Discovered endpoints:** paths come from `.well-known/home`, once per instance. If an endpoint isn't found, the known path is used, `usedFallbackPaths` is set and `fallbackEndpoints` names it. If a service couldn't be read at all (offline, 5xx), discovery runs again 5 minutes later, keeping what it found before; offline, it stops at the first failure instead of waiting out a timeout per service.

If you build a UI, batch taps (e.g. with a 1 s debounce) instead of sending one POST per tap, and don't reload more often than every 30 s.

## Errors

Everything the SDK throws on purpose extends `CookidooError`. A request that got no answer is always a `TypeError`, whatever `fetch` you pass: `fetch`'s own, a `NetworkError` when your `fetch` reports it otherwise (Expo SDK 58's global `fetch` rejects with `FetchError extends Error`; `cause` keeps it), or a `RequestTimeoutError`. So "did the request reach Cookidoo?" is `error instanceof TypeError`.

| Error | When | What to do |
|---|---|---|
| `TypeError` / `NetworkError` / `RequestTimeoutError` | No network, or no answer in time | Offline: retry later. A write may or may not have happened |
| `AuthRequiredError` | No session, the refresh token was rejected, Cookidoo refuses even a fresh token, or the user logged out while the request was in flight. The stored tokens are already cleared | Show the login |
| `AuthServerError` | Vorwerk's login server (or a proxy in front of it) answered an error status while logging in or refreshing; `status`, `body`. The session is kept. Not a `CookidooHttpError`: its 403 or 404 says nothing about Cookidoo data | Retry later |
| `LoginError` | `finishLogin` got a redirect it can't use | Start the login again |
| `NotFoundError` (404, **410**) | The resource doesn't exist. Cookidoo answers **410 Gone** for a deleted recipe | Drop your reference to it. Check the class, not `status === 404` |
| `ForbiddenError` (403) | Cookidoo refused: no active subscription for "My recipes", or an action the account may not take (`body` says which) | Tell the user |
| `RateLimitedError` (429) | Too many requests; `retryAfterSeconds` from `Retry-After` | Wait |
| `CookidooHttpError` | Any other error status; `status`, `body` (first 8 KB) and `code` (Cookidoo's JSON `code`, e.g. `clientError`) | Report it |
| `UnexpectedResponseError` | A success that isn't what the SDK expects (not JSON, missing fields, an HTML page even with a fresh token) | Report it: Cookidoo probably changed, or a maintenance page |
| `RecipeValidationError` | Invalid input, caught before anything is sent | Fix the input |
| `IncompleteCustomRecipeError` | A new recipe was created but couldn't be filled in; `recipeId` and `cause` | Retry with `updateCustomRecipe(recipeId, …)` or delete it |

`NotFoundError`, `ForbiddenError` and `RateLimitedError` extend `CookidooHttpError`, so older checks on `CookidooHttpError` keep working.

## Security

- **Your app never sees the password:** the user logs in on Vorwerk's page (OAuth 2 authorization code with PKCE S256; the `state` is checked, and only the `com.vorwerk.cookidoo://code-grant` redirect is accepted).
- **The token goes to two places only:** the localization's Cookidoo site, which must be HTTPS, and the endpoints that OIDC discovery lists, which must be HTTPS on Vorwerk's login domain (`*.vorwerk-digital.com`). Links found by endpoint discovery are always reduced to paths on the site, so they can't point elsewhere, and URLs that parsers read differently (a backslash, whitespace, control characters, credentials before the host) are never trusted. Discovery documents and the Cloudinary photo upload are sent without it.
- **Sessions end cleanly:** a refresh token that Vorwerk rejects (`invalid_grant`) clears the session; a proxy error or a 5xx doesn't, so a hiccup doesn't log the user out. `logout()` revokes the refresh token (RFC 7009). Work in flight from one session never lands on the next (after a logout or another login).
- **Nothing secret in errors:** error messages carry the request's method and path, never tokens, codes or request bodies; response bodies are capped at 8 KB.
- **Paths can't be escaped:** ids are URL-encoded as one path segment, and `""`, `"."` and `".."` are refused, so `removeCustomRecipe('..')` can't turn into a DELETE of the list.
- **Storage is yours:** tokens live in the `TokenStore` you pass. Use the Keychain/Keystore on a phone (above) and a `0600` file or a secret manager on a server.
- **No runtime dependencies,** and CI fails on any known advisory in the tooling.

## Development

```bash
npm install
npm test          # node:test, runs the TypeScript sources directly
npm run lint      # ESLint + typescript-eslint (strict, type-checked)
npm run typecheck
npm run build
npm run smoke     # live check against every Cookidoo site and the Vorwerk login, with fake tokens (no account)
```

Tests run against fakes; `npm run smoke` checks the real servers without logging in (also weekly in CI). Real accounts are for manual checks only.

The SDK must run on Hermes and in a bare React Native app as well as on Node, where tests run: `test/platform.test.ts` rejects what those lack (regex named groups and lookbehind, `matchAll`, `URL`, `URLSearchParams`, `AbortSignal.timeout`, Node built-ins…).

## Credits

The authentication flow, endpoint discovery and API types are ported from [miaucl/cookidoo-api](https://github.com/miaucl/cookidoo-api) (Python, MIT). When something breaks, check that repo's recent commits to `const.py` and `well_known.py` first.

## License

MIT. See [LICENSE](LICENSE).
