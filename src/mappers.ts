/**
 * Cookidoo's raw JSON (a subset of raw_types.py in cookidoo-api) and its conversion to the
 * public types. Pure functions: no I/O. A response missing what a type needs throws
 * UnexpectedResponseError instead of returning half-filled data.
 */

import { UnexpectedResponseError } from './errors.ts';
import { cleanIngredientName } from './shopping.ts';
import type { Account, Amount, ShoppingItem, ShoppingList, Subscription, UserInfo, WeekDay } from './types.ts';

// Field types are `unknown`: this is what Cookidoo sends, not what we hope it sends.
type Quantity = { value?: number | null; from?: number | null; to?: number | null } | null;

type ItemJSON = {
  id?: unknown;
  ingredientNotation?: unknown;
  isOwned?: unknown;
  quantity?: unknown;
  unitNotation?: unknown;
};

type RecipeJSON = { id?: unknown; title?: unknown; recipeIngredientGroups?: unknown };
type AdditionalItemJSON = { id?: unknown; name?: unknown; isOwned?: unknown };
type PantryJSON = {
  recipes?: RecipeJSON[];
  customerRecipes?: RecipeJSON[];
  additionalItems?: AdditionalItemJSON[];
};

type CommunityProfileJSON = {
  id?: unknown;
  isPublic?: unknown;
  userInfo?: { username?: unknown; description?: unknown; picture?: unknown };
};

/** OIDC userinfo, plus Vorwerk's own fields. */
type AccountJSON = {
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  given_name?: unknown;
  family_name?: unknown;
  preferred_username?: unknown;
  picture?: unknown;
  locale?: unknown;
  createdTime?: unknown;
  customFields?: { country_of_residence?: unknown };
};

type SubscriptionJSON = {
  active?: unknown;
  status?: unknown;
  type?: unknown;
  extendedType?: unknown;
  subscriptionLevel?: unknown;
  subscriptionSource?: unknown;
  startDate?: unknown;
  expires?: unknown;
};

/** A day of the enhanced week: Cookidoo's recipes and the user's own, each with its title. */
type CalendarDayJSON = {
  id?: unknown;
  title?: unknown;
  dayKey?: unknown;
  plannedRecipes?: unknown;
};
type PlannedRecipeJSON = { recipeId?: unknown; recipeType?: unknown; title?: unknown };

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
/** An id as a string: Cookidoo's are strings, a number is accepted, anything else is ''. */
const idOf = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** The objects in an array (null items and other junk dropped), or [] if it isn't one. */
const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v.filter(isObj) as T[]) : []);

function toAmount(q: Quantity): Amount {
  if (!q) return null;
  if (typeof q.value !== 'number' && (typeof q.from !== 'number' || typeof q.to !== 'number')) return null;
  if (q.value) return { min: q.value, max: q.value };
  if (q.from && q.to) return { min: q.from, max: q.to };
  return null;
}

function quantityText(a: Amount): string {
  if (!a) return '';
  return a.min === a.max ? String(a.min) : `${String(a.min)} - ${String(a.max)}`;
}

function toIngredient(i: ItemJSON, recipeId?: string): ShoppingItem {
  const amount = toAmount(isObj(i.quantity) ? i.quantity : null);
  const unit = str(i.unitNotation) ?? '';
  return {
    id: idOf(i.id),
    name: cleanIngredientName(str(i.ingredientNotation) ?? ''),
    detail: [quantityText(amount), unit].join(' ').trim(),
    isOwned: i.isOwned === true,
    amount,
    unit,
    recipeId,
  };
}

export function toAdditional(a: AdditionalItemJSON): ShoppingItem {
  return { id: idOf(a.id), name: str(a.name) ?? '', detail: '', isOwned: a.isOwned === true, amount: null, unit: '' };
}

export function toShoppingList(json: unknown): ShoppingList {
  if (!isObj(json)) throw new UnexpectedResponseError('Unexpected shopping list response');
  const data = json as PantryJSON & Record<string, unknown>;
  const allRecipes = [...list<RecipeJSON>(data.recipes), ...list<RecipeJSON>(data.customerRecipes)];
  return {
    recipes: allRecipes.map((r) => ({ id: idOf(r.id), name: str(r.title) ?? '' })),
    ingredients: allRecipes.flatMap((r) => list<ItemJSON>(r.recipeIngredientGroups).map((i) => toIngredient(i, idOf(r.id)))),
    additional: list<AdditionalItemJSON>(data.additionalItems).map(toAdditional),
  };
}

export function toWeek(json: unknown): WeekDay[] {
  if (!isObj(json)) throw new UnexpectedResponseError('Unexpected week response');
  return list<CalendarDayJSON>(json.myDays).map((d) => ({
    day: str(d.dayKey) ?? idOf(d.id),
    title: str(d.title) ?? '',
    recipes: list<PlannedRecipeJSON>(d.plannedRecipes).map((r) => ({
      id: idOf(r.recipeId),
      name: str(r.title) ?? '',
      custom: r.recipeType === 'CUSTOMER',
    })),
  }));
}

export function toUserInfo(json: unknown): UserInfo {
  const data = (isObj(json) ? json : null) as CommunityProfileJSON | null;
  const info = data?.userInfo;
  if (typeof data?.id !== 'string' || typeof info?.username !== 'string') {
    throw new UnexpectedResponseError('Unexpected user info response');
  }
  return {
    id: data.id,
    username: info.username,
    description: str(info.description),
    picture: str(info.picture),
    isPublic: data.isPublic === true,
  };
}

export function toAccount(json: unknown): Account {
  const data = (isObj(json) ? json : null) as AccountJSON | null;
  if (typeof data?.sub !== 'string' || typeof data.email !== 'string') {
    throw new UnexpectedResponseError('Unexpected account response');
  }
  return {
    id: data.sub,
    email: data.email,
    emailVerified: data.email_verified === true,
    name: str(data.name),
    givenName: str(data.given_name),
    familyName: str(data.family_name),
    username: str(data.preferred_username),
    picture: str(data.picture),
    locale: str(data.locale),
    country: str(data.customFields?.country_of_residence),
    createdAt: str(data.createdTime),
  };
}

/** The active subscription in the list, or null. */
export function toSubscription(json: unknown): Subscription | null {
  if (!Array.isArray(json)) throw new UnexpectedResponseError('Unexpected subscription response');
  const s = (json as unknown[]).find((x): x is SubscriptionJSON => isObj(x) && x.active === true);
  if (!s) return null;
  return {
    active: true,
    status: str(s.status) ?? '',
    type: str(s.type) ?? '',
    extendedType: str(s.extendedType),
    level: str(s.subscriptionLevel) ?? '',
    source: str(s.subscriptionSource) ?? '',
    startDate: str(s.startDate),
    expires: str(s.expires),
  };
}

/** The ids of items Cookidoo just created, from `{ data: [...] }`. */
export function toAddedItems(json: unknown): ShoppingItem[] {
  return list<AdditionalItemJSON>(isObj(json) ? json.data : undefined).map(toAdditional);
}

/** "2026-09-29" for a Date, in the device's time zone (Cookidoo's days are the user's days). */
export function isoDate(d: Date): string {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) throw new RangeError('Expected a valid Date.'); // not TypeError: that means "network"
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
