/** Address matching shared by the popup and the background worker. No DOM or chrome.* use here. */
import { getDomain, getDomainWithoutSuffix } from 'tldts';
import type { Passkey } from '../lib/passkey';
import type { Provider } from '../lib/sso';

/** Host name without "www.", or '' for anything that is not a web address. */
export function hostOf(url: string): string {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
    if (!/^https?:$/.test(u.protocol)) return '';
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * The registrable domain ("site") of a host, using the Public Suffix List including its private
 * section, so alice.github.io and evil.github.io are different sites while
 * us-east-1.signin.aws.amazon.com and console.aws.amazon.com are both amazon.com.
 * Undefined for IP addresses and names like localhost.
 */
function siteOf(host: string): string | undefined {
  return getDomain(host, { allowPrivateDomains: true }) ?? undefined;
}

function sharedLabels(a: string, b: string): number {
  const x = a.split('.').reverse();
  const y = b.split('.').reverse();
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

/**
 * How well a saved address fits the page, 0 meaning "do not offer it". The same host scores
 * highest; otherwise addresses on the same site rank by how much of the name they share, so on
 * us-east-1.signin.aws.amazon.com a login saved for ap-southeast-2.signin.aws.amazon.com ranks
 * above one saved for console.aws.amazon.com, which ranks above one for amazon.com. A login is
 * never offered on example.com.evil.net or on another github.io site.
 */
export function matchScore(saved: string, page: string): number {
  if (!saved || !page) return 0;
  if (saved === page) return 1000;
  const shared = sharedLabels(saved, page);
  const nested = page.endsWith(`.${saved}`) || saved.endsWith(`.${page}`);
  const site = siteOf(page);
  if (!nested && !(site && site === siteOf(saved))) return 0;
  return shared * 10 + (nested ? 5 : 0);
}

export function hostMatches(saved: string, page: string): boolean {
  return matchScore(saved, page) > 0;
}

/** matchScore for an item's saved hosts, honouring the item's own rule (see ItemDraft.match). */
export function itemScore(hosts: string[], page: string, match: 'site' | 'host' | 'never' = 'site'): number {
  if (match === 'never') return 0;
  if (match === 'host') return hosts.some((h) => h === page) ? 1000 : 0;
  return Math.max(0, ...hosts.map((h) => matchScore(h, page)));
}

/**
 * An address only this site gets, from the user's own mailbox by plus addressing:
 * theo@gmail.com on shopee.vn becomes theo+shopee@gmail.com. Gmail, Outlook, iCloud, Proton and
 * Fastmail deliver those to the same inbox, and a leak or spam then shows which site it came from.
 */
export function emailAlias(base: string, host: string): string {
  const m = /^([^@\s+]+)(?:\+[^@\s]*)?@([^@\s]+\.[^@\s]+)$/.exec(base.trim());
  if (!m) return '';
  const label = (getDomainWithoutSuffix(host, { allowPrivateDomains: true }) ?? host.split('.')[0] ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return label ? `${m[1]}+${label}@${m[2]}` : '';
}

export const UNLOCK_KEY = 'kaipass.unlock';
/** Cards and addresses the open vault can fill into payment and address forms (storage.session). */
export const FORM_INDEX_KEY = 'kaipass.forms';
/** The mailbox email aliases are made from (storage.local); empty means the feature is off. */
export const ALIAS_KEY = 'kaipass.alias';
export const FILL_INDEX_KEY = 'kaipass.fill';
export const INLINE_PREFS_KEY = 'kaipass.inline';
/** Hosts the user told us never to offer saving for (storage.local). */
export const NEVER_SAVE_KEY = 'kaipass.neverSave';
/** Logins captured on a page, waiting for the user's answer (storage.session, per tab). */
export const PENDING_KEY = 'kaipass.pending';
/** Bumped by the background worker after it changes this device's copy of the vault. */
export const BUMP_KEY = 'kaipass.bump';

export interface UnlockRecord {
  password: string;
  /** Epoch ms after which the vault counts as locked; null means never. */
  until: number | null;
  /** Auto-lock length, so the background worker can push `until` back on use. */
  minutes: number;
}

/** What the background worker needs to autofill, kept only in memory-only session storage. */
export interface FillEntry {
  id: string;
  title: string;
  username: string;
  password: string;
  otp: string;
  hosts: string[];
  /** When the item was last edited, so new logins can be suggested first. */
  modified?: number;
  /** A logo the user picked for this item (see LogoOverride in lib/brandMatch). */
  logo?: { b?: string; t?: string; h?: string; l?: string };
  /** The item's own matching rule; absent means 'site'. */
  match?: 'host' | 'never';
  /** Signed into with Google, Facebook…: no password to type, the provider's button to press. */
  sso?: Provider;
}

export interface InlinePrefs {
  /** KaiPass icon and suggestion list inside login fields. */
  icon: boolean;
  /** Suggestion card at the top of login pages. */
  toast: boolean;
  /** After filling from a suggestion: press the sign-in button, and carry on through the next steps (password, OTP). */
  autoSubmit: boolean;
  /** Offer to keep passkeys in KaiPass, and to sign in with the ones kept there. */
  passkeys: boolean;
  /** Offer a strong generated password in boxes that set a new password. */
  generator: boolean;
  /** Offer to save or update logins typed into pages. */
  save: boolean;
}

export const defaultInlinePrefs: InlinePrefs = { icon: true, toast: true, autoSubmit: true, passkeys: true, generator: true, save: true };

/** What the user turned off for one site (storage.local, by host name). Saving is the never-save list. */
export const SITE_RULES_KEY = 'kaipass.sites';
export type SiteRule = Partial<Record<'icon' | 'toast' | 'autoSubmit' | 'generator', false>>;
export type SiteRules = Record<string, SiteRule>;
export const SITE_RULE_LABEL: Record<keyof SiteRule | 'save', string> = {
  icon: 'Biểu tượng trong ô',
  toast: 'Thẻ gợi ý',
  autoSubmit: 'Tự đăng nhập',
  generator: 'Gợi ý mật khẩu mạnh',
  save: 'Hỏi lưu đăng nhập',
};

/** The settings in force on `host`: the global ones, with what the user turned off for that site. */
export function prefsFor(base: InlinePrefs, rules: SiteRules, neverSave: string[], host: string): InlinePrefs {
  return { ...base, ...(rules[host] ?? {}), save: base.save && !neverSave.includes(host) };
}

// ---- messages between the content script and the background worker ----

export interface SuggestItem {
  id: string;
  title: string;
  username: string;
  hasOtp: boolean;
  /** "Sign in with …": picking it presses that provider's button on the page. */
  sso?: Provider;
  /** Logo of the site, when it is a well-known one: colours plus an SVG path or a short letter. */
  brand?: { bg: string; ink: string; path: string; letter?: string };
}

/** A card or an address the page may fill, as the in-page list shows it: no secrets. */
export interface FormChoice {
  id: string;
  kind: 'card' | 'address';
  title: string;
  /** "•••• 1234" for a card, the name and street for an address. */
  sub: string;
}

/** What one card or address can put into a form, by the field it belongs in. */
export interface FormValues {
  name?: string;
  number?: string;
  exp?: string;
  csc?: string;
  street?: string;
  street2?: string;
  city?: string;
  region?: string;
  postal?: string;
  country?: string;
  tel?: string;
  email?: string;
}

/** An address typed into a page: billing or shipping. */
export type AddressToSave = Pick<FormValues, 'name' | 'street' | 'street2' | 'city' | 'region' | 'postal' | 'country' | 'tel' | 'email'>;

export interface FormEntry extends FormChoice {
  values: FormValues;
}

export type SavePrompt = 'new' | 'update';

export type Request =
  | { type: 'state' }
  | { type: 'fill'; id: string }
  /** The page shows the next step of the sign-in the user started (a password or OTP box): credentials for it, once. */
  | { type: 'flow'; want: 'password' | 'otp' }
  /** What the user-started fill put on the page, so the same step is not repeated. */
  | { type: 'flowStep'; username: boolean; password: boolean; otp: boolean }
  /** Passkeys kept for this site (`allow`: only these credential ids, when the site names them). */
  | { type: 'pkList'; rpId: string; allow: string[] }
  /** Sign the site's challenge with the passkey on item `id`. */
  | { type: 'pkSign'; id: string; rpId: string; challenge: string }
  /** Make a passkey for this site and keep it in the vault. */
  | { type: 'pkCreate'; rpId: string; rpName: string; user: { id: string; name: string; displayName: string }; challenge: string; exclude: string[] }
  /** The values of one card or address, for the form the user is filling. */
  | { type: 'form'; id: string }
  /** Keyboard shortcut or right-click menu: the frame whose box is focused shows the list. */
  | { type: 'manualFill' }
  | { type: 'open' }
  /** From KaiPass's own fingerprint window, once it has unlocked: show the toolbar popup again for that tab. */
  | { type: 'reopenPopup'; tabId?: number }
  | { type: 'sawUsername'; username: string }
  | { type: 'captured'; username: string; password: string }
  | { type: 'pendingSave' }
  /** `username`: as the user left it in the card (they may type or correct it there). */
  | { type: 'saveAnswer'; action: 'save' | 'dismiss' | 'never'; username?: string; withAddress?: boolean }
  /**
   * A real click on a "Sign in with Google / Facebook…" button, or inside the provider's own sign-in
   * page or frame. `account`: the account picked there, when the click was on one (Google's chooser).
   */
  | { type: 'sso'; provider: Provider; account?: string }
  /** The user picked a "Sign in with …" login: counts as using it. */
  | { type: 'ssoUsed'; id: string }
  /**
   * A payment or address form that was sent: the card (possibly in part, its other boxes being in
   * a payment provider's frames) and the billing or shipping address typed into it.
   */
  | { type: 'capturedForm'; card?: Partial<CardToSave>; address?: AddressToSave }
  /** A card box in a payment provider's frame (Stripe and the like), when the user leaves it. */
  | { type: 'cardPart'; part: 'number' | 'name' | 'exp' | 'month' | 'year' | 'csc'; value: string };

/** A card as typed into a page: digits only, expiry as MM/YY. */
export interface CardToSave {
  number: string;
  name?: string;
  exp?: string;
  csc?: string;
}

export interface PendingSave {
  host: string;
  origin: string;
  username: string;
  password: string;
  prompt: SavePrompt;
  /** id of the login being updated */
  id?: string;
  /** The site was signed into with this provider: saved without a password. */
  provider?: Provider;
  /** A card to save instead of a login (`username` is then the card's title). */
  card?: CardToSave;
  /** An address to save, with the card or on its own (then `username` is its title). */
  address?: AddressToSave;
  at: number;
}

export interface SavePromptReply {
  prompt: SavePrompt | null;
  username?: string;
  host?: string;
  provider?: Provider;
  /** Asking about a card: "•••• 1234 · 07/32" (`username` is the card's title). */
  card?: string;
  /** Asking about an address too (or only): one line of it. */
  address?: string;
}

/** A passkey as the page's card lists it: no key material. */
export interface PasskeyChoice {
  id: string;
  title: string;
  username: string;
}

export interface PkListReply {
  locked: boolean;
  /** While locked: whether a passkey is known to exist for this site. */
  has: boolean;
  /** The site may not use passkeys for that id (not its own domain): leave it to the browser to refuse. */
  bad?: boolean;
  items: PasskeyChoice[];
}

export interface PkReply {
  ok: boolean;
  error?: 'locked' | 'exists' | 'bad' | 'failed';
  /** base64url pieces of the WebAuthn answer, plus `credentialId`. */
  result?: Record<string, string>;
}

/** Passkeys of the open vault, for the background worker (memory-only session storage). */
export const PK_INDEX_KEY = 'kaipass.pk';
/** The sites that have a passkey, kept across locks so a locked KaiPass knows to ask for an unlock. No secrets. */
export const PK_SITES_KEY = 'kaipass.pkSites';

export interface PasskeyEntry {
  id: string;
  title: string;
  username: string;
  passkey: Passkey;
}

export interface StateReply {
  /** A sign-in the user started from a suggestion is still under way in this tab. */
  flow: boolean;
  locked: boolean;
  host: string;
  items: SuggestItem[];
  prefs: InlinePrefs;
  /** Cards and addresses (unlocked only). */
  forms: FormChoice[];
  /** An email address only for this site, when the user set a mailbox for aliases. */
  alias: string;
}

export interface FillReply {
  ok: boolean;
  username?: string;
  password?: string;
  otp?: string;
}
