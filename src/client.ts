import { memoryTokenStore, Session, type PendingLogin, type TokenStore, type Tokens } from './auth.ts';
import { DEFAULT_USER_AGENT, type Localization } from './config.ts';
import { discoverEndpoints, fill, type Discovery, type Endpoint, type Endpoints } from './endpoints.ts';
import { AuthRequiredError, CookidooError, CookidooHttpError, IncompleteCustomRecipeError, RecipeValidationError, UnexpectedResponseError } from './errors.ts';
import {
  isoDate,
  toAccount,
  toAddedItems,
  toShoppingList,
  toSubscription,
  toUserInfo,
  toWeek,
} from './mappers.ts';
import { webCrypto, type CryptoAdapter } from './pkce.ts';
import {
  appendImageFile,
  buildCustomRecipePayload,
  imageForPayload,
  isCustomerImageUrl,
  isNewRecipeSectionNeeded,
  parseCustomRecipe,
  splitCustomRecipePayload,
  validateImage,
  validateRecipeImage,
  type CustomRecipe,
  type CustomRecipeUpdate,
  type NewCustomRecipe,
  type RecipeImage,
} from './recipes.ts';
import { DEFAULT_TIMEOUT_MS, DEFAULT_UPLOAD_TIMEOUT_MS, parseJsonBody, Transport, withTimeout, type Method } from './transport.ts';
import type { Account, OwnershipChange, ShoppingItem, ShoppingList, Subscription, UserInfo, WeekDay } from './types.ts';

export { normalizeHref } from './endpoints.ts';

export type CookidooOptions = {
  localization: Localization;
  /** Default: in memory (lost when the process exits). */
  tokenStore?: TokenStore;
  /** Default: WebCrypto. Required on React Native (see README). */
  crypto?: CryptoAdapter;
  /** Default: the global fetch. */
  fetch?: typeof fetch;
  userAgent?: string;
  /**
   * Longest a request may take, response included, before it's aborted with
   * RequestTimeoutError. Default 30 000 ms; 0 or Infinity turns it off.
   */
  timeoutMs?: number;
  /** The same for photo uploads. Default 120 000 ms. */
  uploadTimeoutMs?: number;
  /** Default: setTimeout. Waits between tries while a new recipe gets ready (tests pass their own). */
  sleep?: (ms: number) => Promise<void>;
  /** Default: Date.now. When to look for endpoints again after a failed discovery (tests pass their own). */
  now?: () => number;
};

/**
 * A recipe just created with POST isn't ready for a PATCH for about 2.3 s: until then
 * Cookidoo answers HTTP 400 "clientError" (seen since 2026-12-16). The first PATCH
 * waits NEW_RECIPE_WAIT_MS, then is tried again every NEW_RECIPE_RETRY_MS while the
 * recipe isn't ready, NEW_RECIPE_TRIES times in all (about 10 s).
 */
const NEW_RECIPE_WAIT_MS = 2000;
const NEW_RECIPE_RETRY_MS = 1000;
const NEW_RECIPE_TRIES = 9;

/**
 * After a discovery that couldn't read every service (offline, 5xx), the known paths are used
 * and discovery runs again this much later. Cookidoo serves those documents with max-age=300.
 */
const DISCOVERY_RETRY_MS = 5 * 60 * 1000;

function isNotReadyYet(e: unknown): boolean {
  return e instanceof CookidooHttpError && e.status === 400 && e.code === 'clientError';
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

function parseJsonOrNull(text: string): unknown {
  try {
    return parseJsonBody(text, 'response');
  } catch {
    return null;
  }
}

/**
 * Reads a response with `mapper`. Anything unexpected while reading it is an
 * UnexpectedResponseError: never a TypeError, which callers take for a network failure.
 */
function read<T>(what: string, mapper: () => T): T {
  try {
    return mapper();
  } catch (e) {
    if (e instanceof CookidooError) throw e;
    throw new UnexpectedResponseError(`Unexpected ${what} response`, { cause: e });
  }
}

function requireRecipeId(id: unknown, what = 'The recipe id'): string {
  if (typeof id !== 'string' || !id.trim()) throw new RecipeValidationError(`${what} must not be empty.`);
  return id;
}

/**
 * Cookidoo client. One instance per user session: it queues its requests so that only one is
 * in flight at a time, discovers the endpoints once, and refreshes the token when needed.
 * Errors: see errors.ts (AuthRequiredError, CookidooHttpError and its subclasses, …).
 */
export class Cookidoo {
  readonly localization: Localization;
  private readonly session: Session;
  private readonly transport: Transport;
  private readonly fetch: typeof fetch;
  private readonly userAgent: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private discovery: { result: Promise<Discovery>; retryAt: number } | null = null;
  private lastDiscovery: Discovery | null = null;

  constructor(options: CookidooOptions) {
    const loc = options.localization as Partial<Localization> | undefined;
    if (!loc?.apiEndpoint || !loc.language || !loc.countryCode) {
      throw new TypeError('`localization` needs countryCode, language and apiEndpoint (see localizationFor).');
    }
    this.localization = options.localization;
    // Bound late, so a fetch installed (or mocked) after the client is created is used.
    const base: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.fetch = withTimeout(base, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      uploadTimeoutMs: options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS,
    });
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    let crypto = options.crypto;
    this.session = new Session({
      localization: options.localization,
      store: options.tokenStore ?? memoryTokenStore(),
      // WebCrypto is only looked up at login time: reading data with stored tokens doesn't need it.
      crypto: {
        randomBytes: (n) => (crypto ??= webCrypto()).randomBytes(n),
        sha256: (d) => (crypto ??= webCrypto()).sha256(d),
      },
      fetch: this.fetch,
      userAgent: this.userAgent,
    });
    this.transport = new Transport({ baseUrl: options.localization.apiEndpoint, fetch: this.fetch, session: this.session });
  }

  /** True if some endpoint couldn't be discovered and its known path is used instead. */
  get usedFallbackPaths(): boolean {
    return (this.lastDiscovery?.fallbacks.length ?? 0) > 0;
  }

  /** The endpoints that use their known path because discovery didn't find them (for diagnostics). */
  get fallbackEndpoints(): readonly Endpoint[] {
    return this.lastDiscovery?.fallbacks ?? [];
  }

  // --- Session --------------------------------------------------------------

  /** Vorwerk login URL. Open it in a WebView/browser and wait for the redirect. */
  startLogin(): Promise<PendingLogin> {
    return this.session.startLogin();
  }

  /** `redirectUrl` is the com.vorwerk.cookidoo://code-grant?code=… URL Vorwerk redirects to. */
  finishLogin(pending: PendingLogin, redirectUrl: string): Promise<Tokens> {
    return this.session.finishLogin(pending, redirectUrl);
  }

  async isLoggedIn(): Promise<boolean> {
    try {
      await this.session.validTokens();
      return true;
    } catch (e) {
      if (e instanceof AuthRequiredError) return false;
      throw e;
    }
  }

  /**
   * Forgets the session on this device and asks Vorwerk to revoke it (best effort, a few
   * seconds at most). `{ revoke: false }` only forgets it locally.
   */
  logout(options?: { revoke?: boolean }): Promise<void> {
    return this.session.logout(options);
  }

  // --- Reading --------------------------------------------------------------

  /** The user's Cookidoo community profile: username, description and picture. */
  async getUserInfo(): Promise<UserInfo> {
    const json = await this.call('GET', 'userProfile');
    return read('user info', () => toUserInfo(json));
  }

  /** The Vorwerk account behind the login (OIDC userinfo): email, name, country… */
  async getAccount(): Promise<Account> {
    const url = await this.transport.serial(() => this.session.userInfoEndpoint());
    // Discovery only accepts https endpoints on Vorwerk's login domain: safe for the token.
    const json = await this.transport.request('GET', url, { trusted: true });
    return read('account', () => toAccount(json));
  }

  /** The active Cookidoo subscription, or null if there is none. */
  async getSubscription(): Promise<Subscription | null> {
    const json = await this.call('GET', 'subscriptions');
    return read('subscription', () => toSubscription(json));
  }

  async getShoppingList(): Promise<ShoppingList> {
    const json = await this.call('GET', 'pantryHome');
    return read('shopping list', () => toShoppingList(json));
  }

  /** Meal plan for the week containing `day` (default today, in the device's time zone). */
  async getWeek(day = new Date()): Promise<WeekDay[]> {
    const json = await this.call('GET', 'myWeek', { vars: { day: isoDate(day) } });
    return read('week', () => toWeek(json));
  }

  /**
   * Plans recipes from "My recipes" for a day of the week (default today, in the device's time
   * zone). For today it's Cookidoo's "Cook today". Recipes already planned that day stay.
   */
  async addCustomRecipesToDay(recipeIds: string[], day = new Date()): Promise<void> {
    if (!Array.isArray(recipeIds) || recipeIds.length === 0 || recipeIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new RecipeValidationError('Pass at least one recipe id, none of them empty.');
    }
    await this.call('PUT', 'myDay', { body: { recipeIds, dayKey: isoDate(day), recipeSource: 'CUSTOMER' } });
  }

  /** Takes a recipe from "My recipes" off a day of the week (default today). */
  async removeCustomRecipeFromDay(recipeId: string, day = new Date()): Promise<void> {
    requireRecipeId(recipeId);
    await this.call('DELETE', 'myDayRecipe', { vars: { day: isoDate(day), id: recipeId }, query: '?recipeSource=CUSTOMER' });
  }

  // --- Writing (shopping list) ----------------------------------------------

  async setIngredientsOwned(changes: OwnershipChange[]): Promise<void> {
    if (changes.length === 0) return;
    const ts = nowSeconds();
    await this.call('POST', 'ingredientsOwnership', {
      body: { ingredients: changes.map((c) => ({ id: c.id, isOwned: c.isOwned, ownedTimestamp: ts })) },
    });
  }

  async setAdditionalOwned(changes: OwnershipChange[]): Promise<void> {
    if (changes.length === 0) return;
    const ts = nowSeconds();
    await this.call('POST', 'additionalOwnership', {
      body: { additionalItems: changes.map((c) => ({ id: c.id, isOwned: c.isOwned, ownedTimestamp: ts })) },
    });
  }

  /** Items are created unchecked (isOwned=false). Returns them with their new ids. */
  async addAdditionalItems(names: string[]): Promise<ShoppingItem[]> {
    if (names.length === 0) return [];
    const json = await this.call('POST', 'additionalAdd', { body: { itemsValue: names } });
    return read('added items', () => toAddedItems(json));
  }

  async renameAdditionalItem(id: string, name: string): Promise<void> {
    await this.call('POST', 'additionalEdit', { body: { additionalItems: [{ id, name }] } });
  }

  async removeAdditionalItems(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.call('POST', 'additionalRemove', { body: { additionalItemIDs: ids } });
  }

  // --- My recipes (custom recipes) -------------------------------------------
  // Note: Cookidoo rate-limits this service (10 requests per minute observed).

  async listCustomRecipes(): Promise<CustomRecipe[]> {
    const res = await this.call('GET', 'customRecipes', { accept: CUSTOM_RECIPE_ACCEPT });
    const items = (res as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) throw new UnexpectedResponseError('Unexpected custom recipe list response');
    return items.map((r) => this.toCustomRecipe(r));
  }

  /** A recipe from "My recipes". A deleted one throws NotFoundError (Cookidoo answers 410). */
  async getCustomRecipe(id: string): Promise<CustomRecipe> {
    requireRecipeId(id);
    return this.toCustomRecipe(await this.call('GET', 'customRecipe', { vars: { id }, accept: CUSTOM_RECIPE_ACCEPT }));
  }

  /**
   * Creates a recipe in "My recipes": creates an empty recipe, waits for it to be
   * ready (about 2 s), fills it in with one PATCH per section it needs (usually 5:
   * tools, yield, times, ingredients, steps) and reloads it. Validates everything
   * locally first. If filling in fails after the empty recipe exists, throws
   * IncompleteCustomRecipeError with its id.
   */
  async createCustomRecipe(recipe: NewCustomRecipe): Promise<CustomRecipe> {
    validateImage(recipe.image);
    const payload = buildCustomRecipePayload({
      name: recipe.name,
      ingredients: recipe.ingredients,
      instructions: recipe.instructions,
      servingSize: recipe.servingSize,
      activeTime: recipe.activeTime,
      totalTime: recipe.totalTime,
      tools: recipe.tools?.length ? recipe.tools : ['TM7'],
      unitText: recipe.unitText ?? 'portion',
      image: recipe.image ?? null,
      imageOwnedByUser: recipe.image !== undefined,
      hints: recipe.hints ?? [],
      workStatus: recipe.workStatus ?? 'PRIVATE',
      requiresAnnotationsCheck: recipe.requiresAnnotationsCheck ?? false,
    });
    const created = await this.call('POST', 'customRecipes', { body: { recipeName: recipe.name } });
    const id = (created as { recipeId?: unknown } | null)?.recipeId;
    if (typeof id !== 'string' || !id) throw new UnexpectedResponseError('No recipe id returned when creating the recipe');
    try {
      await this.patchSections(id, splitCustomRecipePayload(payload, isNewRecipeSectionNeeded), { newRecipe: true });
      return await this.getCustomRecipe(id);
    } catch (e) {
      throw new IncompleteCustomRecipeError(id, e);
    }
  }

  /** Copies a Cookidoo recipe (e.g. "r166987") into "My recipes" so you can edit it. */
  async copyRecipeToCustom(recipeId: string, servingSize: number): Promise<CustomRecipe> {
    requireRecipeId(recipeId);
    if (typeof servingSize !== 'number' || !(servingSize > 0) || !Number.isFinite(servingSize)) {
      throw new RecipeValidationError('Recipe servings must be greater than zero.');
    }
    const p = await this.endpoints();
    const recipeUrl = `${this.siteUrl()}/${fill(p.recipeDetails, { ...this.lang(), id: recipeId })}`;
    return this.toCustomRecipe(await this.call('POST', 'customRecipes', { body: { recipeUrl, servingSize } }));
  }

  /**
   * Updates the given fields; the rest keep their current value (load, one PATCH
   * per section that changed, reload). Leaving `image` out keeps the current photo.
   */
  async updateCustomRecipe(id: string, changes: CustomRecipeUpdate): Promise<CustomRecipe> {
    requireRecipeId(id);
    validateImage(changes.image);
    const current = await this.getCustomRecipe(id);
    const image = changes.image ?? current.image;
    // A photo the user uploaded only survives if its path can be recovered from the
    // display URL. (A Vorwerk photo on a copied recipe can't be sent back, and is dropped.)
    if (changes.image === undefined && image !== null && isCustomerImageUrl(image) && imageForPayload(image) === null) {
      throw new RecipeValidationError('Cannot preserve the existing custom recipe image.');
    }
    const payload = buildCustomRecipePayload({
      name: changes.name ?? current.name,
      ingredients: changes.ingredients ?? current.ingredients,
      instructions: changes.instructions ?? current.instructions,
      servingSize: changes.servingSize ?? current.servingSize,
      activeTime: changes.activeTime ?? current.activeTime,
      totalTime: changes.totalTime ?? current.totalTime,
      tools: changes.tools ?? current.tools,
      unitText: changes.unitText ?? current.unitText,
      image,
      imageOwnedByUser:
        changes.imageOwnedByUser ?? (changes.image !== undefined ? true : current.imageOwnedByUser),
      hints: changes.hints ?? current.hints,
      workStatus: changes.workStatus ?? current.workStatus,
      requiresAnnotationsCheck: changes.requiresAnnotationsCheck ?? current.requiresAnnotationsCheck,
    });
    // Only the sections that change: Cookidoo takes one per PATCH and limits how many
    // updates a recipe gets in a short time.
    let before: Record<string, unknown> | null;
    try {
      before = buildCustomRecipePayload(current);
    } catch {
      before = null; // The stored recipe doesn't validate: send every section.
    }
    const changed = splitCustomRecipePayload(
      payload,
      (s) => before === null || Object.keys(s).some((k) => JSON.stringify(s[k]) !== JSON.stringify(before[k])),
    );
    await this.patchSections(id, changed);
    return this.getCustomRecipe(id);
  }

  /**
   * One PATCH per section, in order; stops at the first one Cookidoo rejects. On a
   * `newRecipe`, the first PATCH waits for the recipe to be ready (see NEW_RECIPE_TRIES).
   */
  private async patchSections(id: string, sections: Record<string, unknown>[], { newRecipe = false } = {}): Promise<void> {
    if (newRecipe && sections.length) await this.sleep(NEW_RECIPE_WAIT_MS);
    for (const [i, section] of sections.entries()) {
      for (let attempt = 1; ; attempt++) {
        try {
          await this.call('PATCH', 'customRecipe', { vars: { id }, body: section });
          break;
        } catch (e) {
          if (!newRecipe || i > 0 || attempt >= NEW_RECIPE_TRIES || !isNotReadyYet(e)) throw e;
          await this.sleep(NEW_RECIPE_RETRY_MS);
        }
      }
    }
  }

  /**
   * Uploads a photo and sets it as the recipe's image, like the Cookidoo
   * website does: Cookidoo signs the upload, the file goes to Vorwerk's
   * Cloudinary account, and a PATCH sets the stored path on the recipe
   * (2 requests to Cookidoo, plus a reload if the PATCH doesn't answer with the
   * recipe). The photo is validated locally first; if the signature or the
   * upload fails, the recipe isn't touched.
   *
   * `ownedByUser` declares that the user owns the photo's rights. The website
   * sends false for private recipes and asks for it before sharing publicly.
   * Default: false.
   */
  async uploadCustomRecipeImage(
    recipeId: string,
    image: RecipeImage,
    options: { ownedByUser?: boolean } = {},
  ): Promise<CustomRecipe> {
    requireRecipeId(recipeId);
    validateRecipeImage(image);
    const p = await this.endpoints();
    // Cookidoo signs exactly these parameters; Cloudinary must receive the same ones.
    const signed = { timestamp: nowSeconds(), source: 'uw' };
    const res = await this.transport.request('POST', `${fill(p.customRecipes, this.lang())}/image/signature`, { body: signed });
    const signature = (res as { signature?: unknown } | null)?.signature;
    if (typeof signature !== 'string' || !signature) throw new UnexpectedResponseError('Unexpected image signature response');
    const path = await this.uploadToCloudinary(image, { ...signed, signature });
    const patched = await this.call('PATCH', 'customRecipe', {
      vars: { id: recipeId },
      body: { image: path, isImageOwnedByUser: options.ownedByUser ?? false },
    });
    // The PATCH answers with the full recipe; reload it only if it didn't.
    try {
      return this.toCustomRecipe(patched);
    } catch {
      return this.getCustomRecipe(recipeId);
    }
  }

  /** Sends the photo to Vorwerk's Cloudinary account (queued, without the Cookidoo token). */
  private uploadToCloudinary(image: RecipeImage, signed: Record<string, string | number>): Promise<string> {
    return this.transport.serial(async () => {
      const form = new FormData();
      form.append('api_key', CLOUDINARY_API_KEY);
      for (const [key, value] of Object.entries(signed)) form.append(key, String(value));
      form.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
      appendImageFile(form, image);
      // No Content-Type: fetch sets multipart/form-data with its boundary.
      const r = await this.fetch(CLOUDINARY_UPLOAD_URL, { method: 'POST', body: form });
      const text = await r.text().catch(() => '');
      // A 401 here is about the signature, not the Cookidoo session: no refresh. Not a
      // NotFoundError either: that would read as "the recipe is gone".
      if (!r.ok) throw new CookidooHttpError('POST Cloudinary image upload', r.status, text);
      const body = parseJsonOrNull(text) as { public_id?: unknown; format?: unknown } | null;
      const path =
        typeof body?.public_id === 'string' && typeof body.format === 'string' ? `${body.public_id}.${body.format}` : null;
      if (path === null || imageForPayload(path) !== path) throw new UnexpectedResponseError('Unexpected image upload response');
      return path;
    });
  }

  /** Deletes a recipe from "My recipes". An already deleted one throws NotFoundError (410). */
  async removeCustomRecipe(id: string): Promise<void> {
    requireRecipeId(id);
    await this.call('DELETE', 'customRecipe', { vars: { id } });
  }

  private toCustomRecipe(json: unknown): CustomRecipe {
    return read('custom recipe', () => parseCustomRecipe(json, this.siteUrl(), this.localization.language));
  }

  // --- Internals ------------------------------------------------------------

  private lang() {
    return { language: this.localization.language };
  }

  private siteUrl(): string {
    return this.localization.apiEndpoint.replace(/\/+$/, '');
  }

  /** An authenticated request to one of the discovered endpoints. */
  private async call(
    method: Method,
    endpoint: Endpoint,
    { vars = {}, body, accept, query = '' }: { vars?: Record<string, string>; body?: unknown; accept?: string; query?: string } = {},
  ): Promise<unknown> {
    const p = await this.endpoints();
    const path = fill(p[endpoint], { ...this.lang(), ...vars });
    return this.transport.request(method, `${path}${query}`, { body, accept });
  }

  /**
   * The endpoints' paths, discovered once per client through the request queue. If some
   * service couldn't be read, the known paths are used and discovery is retried later.
   */
  private endpoints(): Promise<Endpoints> {
    if (!this.discovery || this.now() >= this.discovery.retryAt) {
      const entry = {
        result: this.transport.serial(() => discoverEndpoints(this.fetch, this.siteUrl(), this.userAgent, this.lastDiscovery)),
        retryAt: Number.POSITIVE_INFINITY,
      };
      this.discovery = entry;
      void entry.result.then((d) => {
        this.lastDiscovery = d;
        if (!d.complete) entry.retryAt = this.now() + DISCOVERY_RETRY_MS;
      });
    }
    return this.discovery.result.then((d) => d.paths);
  }
}

// Vorwerk's Cloudinary account for photos in "My recipes". These are public
// values: the Cookidoo website's upload widget sends them from the browser.
const CLOUDINARY_UPLOAD_URL = 'https://api-eu.cloudinary.com/v1_1/vorwerk-users-gc/image/upload';
const CLOUDINARY_API_KEY = '993585863591145';
const CLOUDINARY_UPLOAD_PRESET = 'prod-customer-recipe-signed';

/** The created-recipes service only returns full recipes with this media type. */
const CUSTOM_RECIPE_ACCEPT = 'application/vnd.vorwerk.customer-recipe.full+json';
