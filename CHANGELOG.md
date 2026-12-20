# Changelog

## 0.7.0

Hardening: errors an app can act on, sessions that survive network and proxy problems, timeouts, stricter security checks and support for any country. Drop-in for 0.6.x: every export is still there.

**Errors you can act on**

- **`NotFoundError` for 404 and 410.** Cookidoo answers **410 Gone** for a deleted recipe in "My recipes", so apps checking `status === 404` never recognised it. Also `ForbiddenError` (403) and `RateLimitedError` (429, with `retryAfterSeconds`). All three extend `CookidooHttpError` and keep the real `status`; `CookidooHttpError` gains `code` (Cookidoo's JSON `code`, e.g. `clientError`).
- **`CookidooError`** is the base of everything the SDK throws on purpose. **`UnexpectedResponseError`** replaces the bare `Error`/`SyntaxError` for successful answers the SDK can't read; **`LoginError`** for unusable login redirects; **`AuthServerError`** (`status`, `body`) for an error status from Vorwerk's login server. It's not a `CookidooHttpError` on purpose: a Cloudflare 403 in front of the token endpoint must not read as "no subscription".
- **An expired session that answers with the login page** (200 with HTML instead of a 401) is treated as a rejected token: one refresh, one retry. Before, it failed with a `SyntaxError` and the app couldn't tell the session was gone. An HTML page even with a fresh token (maintenance, a content filter) is an `UnexpectedResponseError` and keeps the session. The check reads the body: an empty or JSON answer labelled `text/html` is an answer, so a write is never sent twice.
- **`AuthRequiredError` means the session is gone:** a 401 even with a freshly refreshed token clears the stored tokens, unless a new login replaced them meanwhile.
- **Offline is always a `TypeError`, on Expo too:** Expo SDK 58 replaces the global `fetch` with `expo/fetch`, which rejects with `FetchError extends Error` when the network fails. Apps telling "offline" apart with `instanceof TypeError` (as this SDK documented) never saw it, and showed a generic error instead of "no connection". A failed fetch or body read that isn't a `TypeError` is now a **`NetworkError`** (extends `TypeError`, `cause` is what the fetch threw), with or without a timeout.
- **Never a false "offline":** a request body that isn't JSON (a `BigInt`, a cycle) is a `CookidooError`, and junk in a response (`null` items, missing fields) is read leniently or is an `UnexpectedResponseError`, never a `TypeError`.

**Robustness**

- **Timeouts on every request** (`timeoutMs`, default 30 s; `uploadTimeoutMs`, default 120 s), covering the response body too. A request that hung used to block the client's queue forever. `RequestTimeoutError` extends `TypeError`, like fetch's own network errors, so apps that treat `TypeError` as "offline" keep working.
- **A proxy hiccup no longer logs the user out:** only a refresh token Vorwerk rejects (`invalid_grant`, `invalid_client`, `unauthorized_client`, or a 401) ends the session. A 400 HTML page from Cloudflare, a 403 or a 5xx from the token endpoint keep the tokens for the next try.
- **Sessions don't cross:** a refresh or a request still in flight when the user logs out (or logs in as someone else) can't bring the old session back or clear the new one. Clients sharing one `TokenStore` (one per localization) no longer log each other out when both refresh at once: the loser uses the tokens the winner stored.
- **Endpoint discovery found every endpoint again:** `planning:api-my-day-recipes` is published as `{recipeId}`, which the alias table didn't map to our `{id}`, so it always fell back and `usedFallbackPaths` was always `true` on every site, hiding real API changes. New `fallbackEndpoints` names the endpoints that fell back. A discovery that failed (offline, 5xx) is retried after 5 minutes instead of being kept for the client's lifetime; it stops at the first network error (offline, it used to make the queue wait out a timeout per service, about 3 minutes with the defaults) and keeps the paths it found before for services it couldn't read.
- **Token expiry:** an unreadable `expires_in` used to give `expiresAt: NaN`, so the token was never refreshed ahead of time; it now gets the default lifetime, and `isExpiring` treats a non-finite expiry as expiring.
- **Recipe names over 120 characters** are refused locally (`RecipeValidationError`, `MAX_RECIPE_NAME_LENGTH`), counted as Cookidoo counts them (an emoji is one character). Cookidoo answers 400 to longer names.
- **React Native without Expo:** the SDK no longer uses `URL`, `URLSearchParams` or `matchAll`, which React Native or Hermes implement partially. A test rejects them, along with regex features Hermes lacks and Node built-ins.

**Security**

- **The token only goes to HTTPS:** the localization's site must be `https://`, and OIDC discovery's endpoints must be HTTPS on Vorwerk's login domain (`*.vorwerk-digital.com`), checked before any code or token is sent. An absolute URL on another host is refused. URLs that parsers can read differently are refused too (a backslash, whitespace, control characters or credentials in the host: `https://evil.example\.vorwerk-digital.com` is `evil.example` to WHATWG and OkHttp), and a discovered link can't smuggle an absolute URL into its path. A missing or untrusted revocation or userinfo endpoint only disables logout's revocation or `getAccount`, not the login.
- **`logout()` revokes the refresh token** at Vorwerk's revocation endpoint (RFC 7009), in the background and best effort: it resolves as soon as the session is forgotten, as before. `logout({ revoke: false })` skips the revocation.
- **`finishLogin` only accepts the `com.vorwerk.cookidoo://code-grant` redirect** and requires the `state`.
- **Ids are one path segment:** `""`, `"."` and `".."` are refused, so `removeCustomRecipe('..')` can no longer become a DELETE of the recipe list.
- Error bodies are capped at 8 KB; error messages never include tokens, codes or request bodies.

**Any country**

- **`resolveLocalization({ country, language })`** returns the best localization for an account (`getAccount().country` and `.locale`), for any country in the world, and never throws: the country's own site (in the closest language it serves) or `cookidoo.international`. Checked on 2026-12-20: the Vorwerk login accepts any market and shows the same page.
- Shopping helpers take `{ locale, formatNumbers }`: Vietnamese keeps its tones when merging items ("bò" beef and "bó" bunch were merged before), and quantities can use the locale's decimal separator. Defaults are unchanged.

**Structure**

- `client.ts` was split by responsibility: `transport.ts` (HTTP, timeouts, queue, auth retry, error mapping), `endpoints.ts` (discovery), `mappers.ts` (raw JSON to public types), `errors.ts` and `url.ts`. `Cookidoo` keeps the same API and only says what to send and what the answer means.

**Checks**

- 132 tests (59 before), including platform guards and a check that every 0.6.2 export is still there.
- `npm run smoke`: a live check of every site and the login with fake tokens (no account): discovery, all 26 site/language pairs, and the real 401 → refresh → `invalid_grant` → `AuthRequiredError` path. 86/86 passed on 2026-12-20; it also runs weekly in CI.
- CI audits dependencies and checks the package contents; dev dependency advisories fixed.

## 0.6.2

- **Saving recipes works again.** Since 2026-12-16 Cookidoo rejected every `createCustomRecipe` and `updateCustomRecipe` with HTTP 400 `{"code":"clientError"}` ("Lo sentimos, ha ocurrido un problema."), with no field named. Two changes on Cookidoo's side, found by comparing with its website (2026-12-18):
  - **One section per PATCH.** A PATCH may change only one part of a recipe: `name`, `image` with `isImageOwnedByUser`, `tools`, `yield`, the three times together, `ingredients`, `instructions`, `hints`, `workStatus` or `recipeMetadata`, as the website's editor does. Any two of them together, or the full payload, get the 400. Recipes are now saved one section per PATCH: on create, only the sections a new recipe doesn't already have (the name comes with the POST; no photo, no hints, `PRIVATE` and no annotations check are skipped); on update, only the sections that changed.
  - **New recipes need a moment.** For about 2.3 s after the POST, any PATCH to the new recipe gets the same 400. `createCustomRecipe` now waits 2 s, then tries again every second while Cookidoo answers `clientError`, for about 10 s, before giving up with `IncompleteCustomRecipeError`.
- `CookidooOptions.sleep` replaces the wait (for tests).
- Verified against the live API (cookidoo.international, es): a 9-ingredient, 15-step recipe with ingredient chips, TTS and dough mode saved with the new flow (POST, first PATCH ready at about 3 s, 6 sections, all 200) and reads back complete.

## 0.6.1

- **Annotation times in halves:** times were read as whole seconds, so a turbo of 0.5 s came back without a time, and saving the recipe again (`updateCustomRecipe`) was rejected by Cookidoo with HTTP 400. Times are now read as they are (0.5, 1.5). Verified against the live API (2026-10-05).

## 0.6.0

- **Cook today / meal plan:** `addCustomRecipesToDay(recipeIds, day?)` plans recipes from "My recipes" for a day (today by default: Cookidoo's "Cook today"), and `removeCustomRecipeFromDay(recipeId, day?)` takes one off. Verified against the live API (2026-10-05).
- **`getWeek` shows the user's own recipes:** the plain week only lists their ids, so they were missing. It now reads the enhanced week, which names every planned recipe; each one says whether it's from "My recipes" (`custom`).
- **All yield units:** `YIELD_UNITS` lists the ten units of Cookidoo's recipe editor (`portion`, `slice`, `piece`, `gram`, `litre`, `ounce`, `cup`, `glass`, `bottle`, `jar`), and `YieldUnit` names them all. Verified against the live API (2026-10-05): a recipe yielding 300 `gram` and then 2 `jar` was stored as sent. Yields in quarters (1.5 litres) are now read as they are, instead of as 0, and recipes are checked locally for a yield over `MAX_YIELD` (9999) or not in quarters (`RecipeValidationError`).
- **Expo SDK 57 photo uploads:** `uploadCustomRecipeImage` accepts any Blob-like `data` (an object with `size` and `arrayBuffer()` that doesn't extend the global `Blob`), such as an `expo-file-system` `File`, and sends it as it is. Expo's `fetch` can't upload React Native's `{ uri }` form parts ("Unsupported FormDataPart implementation"), found from Expo Go; the README now recommends `new File(asset.uri)` for Expo, and `uri` only for React Native's own `fetch`.

## 0.5.0

- **Recipe photos:** `uploadCustomRecipeImage(recipeId, image, { ownedByUser? })` uploads a JPEG or PNG (up to 10 MB) and sets it on a recipe in "My recipes", returning the updated recipe. Same flow as the Cookidoo website, reverse-engineered by other projects: Cookidoo signs the upload, the file goes to Vorwerk's Cloudinary account, and a PATCH sets the stored path. In Node pass the bytes (`data`); in React Native/Expo pass the file `uri` (e.g. from expo-image-picker). Validated locally first (`RecipeValidationError`); a failed signature or upload leaves the recipe untouched.
- `imageOwnedByUser` is now read from `isImageCopyrightOwned`, the name Cookidoo uses in its responses, so `updateCustomRecipe` keeps it instead of resetting it to false.
- `updateCustomRecipe` refuses (`RecipeValidationError`) to drop a photo you uploaded if its path can't be recovered; a Vorwerk photo on a copied recipe is still dropped, as before.
- The CLI example has `upload-image <recipeId> <photo>`.
- Verified against the live API (2026-10-04): create a recipe, upload a 1200×900 JPEG, read it back (photo and thumbnail served from `ugc.assets.tmecosys.com` with HTTP 200, `imageOwnedByUser` false), rename it with `updateCustomRecipe` (photo and flag kept) and delete it. The real flow matched the implementation, so no code changes were needed.

## 0.4.0

- `getAccount()` returns the Vorwerk account from the OIDC userinfo endpoint: email, name, username, picture, locale, country of residence and creation date (`Account`).
- `getUserInfo()` returns the Cookidoo community profile: `id`, `username`, `description`, `picture` and `isPublic` (`UserInfo`). Ported from cookidoo-api.
- `getSubscription()` returns the active subscription (level, status, start and expiry dates), or `null` (`Subscription`). Ported from cookidoo-api.
- Endpoint discovery now also reads `community/profile` and `ownership`.

## 0.3.1

- **Published on npm** as `cookidoo-sdk-js` (`npm install cookidoo-sdk-js`). Installing from GitHub is no longer needed. No code changes since 0.3.0.

## 0.3.0

- **All countries:** `localizationFor(countryCode, language?)` and `COUNTRIES` cover the 54 countries in cookidoo-api's localization.json, each with its site, languages and a default language. Every site and site/language pair was checked (they answer and endpoint discovery works). An account's token reads its data in all 10 languages of the international site; on other sites the token works too, but Australia, Canada, Mexico and the US keep their data separately (an empty list there), so use the user's own country. Logging in from other countries hasn't been tested. `URUGUAY` is still exported.

## 0.2.2

- `unitText` is typed as `YieldUnit`: Cookidoo only accepts a fixed list of yield units and rejects free text (such as "pan") with HTTP 400. Known values: `portion`, `gram`, `slice`. The README and `examples/recipe.json` used "loaf" and are fixed.
- Verified against the live API (2026-09-29) from React Native/Expo Go: list, get, copy, delete, and create/update both a plain recipe and one with ingredient, TTS (time/temperature/speed) and MODE (dough) annotations.

## 0.2.1

- HTTP errors are now `CookidooHttpError`, with `status` and the response `body`; the message includes what Cookidoo answered, which usually says which field was rejected.

## 0.2.0

- **My recipes:** `listCustomRecipes`, `getCustomRecipe`, `createCustomRecipe`, `copyRecipeToCustom`, `updateCustomRecipe` and `removeCustomRecipe`, with typed steps, Thermomix settings and annotations. Ported from cookidoo-api.
- Endpoint discovery now matches cookidoo-api: path variables are mapped by position, so endpoints with ids (`{id}`, `{recipeId}`) are discovered instead of falling back to the known path. `normalizeHref(href, shape)` takes the expected template as a second argument.
- The CLI example can list, show, create and delete recipes.

## 0.1.0

- OAuth + PKCE login, token refresh, shopping list and weekly plan (read), shopping list writes, shopping list helpers.
