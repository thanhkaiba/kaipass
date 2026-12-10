/**
 * Background service worker. Answers the content script on web pages: which saved logins fit the
 * frame it runs in, and the credentials for one of them when the user picks it.
 *
 * It never trusts what the page or content script says about where it is: the frame's address
 * comes from Chrome (`sender.url`), and credentials are only handed to a frame whose host matches
 * the login's saved address.
 */
import * as brandData from '../icons/brands';
import { brandFor, inkOn, resolveOverride } from '../lib/brandMatch';
import { providerOfHost } from '../lib/sso';
import { parseOtp, totp } from '../lib/totp';
import { bumpUsage, lastTouched, readUsage } from '../lib/usage';
import { stillInUse } from './browser';
import { createPasskey, rpIdAllowed, signWithPasskey } from '../lib/passkey';
import { backgroundSync, saveForm, saveLogin, savePasskey } from './worker-vault';
import { addressLine, addressTitle, cardTitle, digitsOf, luhnOk, normalExpiry, sameAddress } from '../lib/forms';
import {
  defaultInlinePrefs,
  FILL_INDEX_KEY,
  FORM_INDEX_KEY,
  ALIAS_KEY,
  emailAlias,
  type FormEntry,
  hostOf,
  itemScore,
  prefsFor,
  SITE_RULES_KEY,
  type SiteRules,
  INLINE_PREFS_KEY,
  NEVER_SAVE_KEY,
  PENDING_KEY,
  UNLOCK_KEY,
  type PendingSave,
  type CardToSave,
  type AddressToSave,
  type SavePromptReply,
  type FillEntry,
  type FillReply,
  type PasskeyEntry,
  type PkListReply,
  type PkReply,
  PK_INDEX_KEY,
  PK_SITES_KEY,
  type InlinePrefs,
  type Request,
  type StateReply,
  type UnlockRecord,
} from './match';

// Keep session storage (master password, fill index) out of reach of content scripts.
void chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

async function unlocked(): Promise<UnlockRecord | undefined> {
  const record = (await chrome.storage.session.get(UNLOCK_KEY))[UNLOCK_KEY] as UnlockRecord | undefined;
  if (!record) return undefined;
  if (record.until !== null && record.until < Date.now()) {
    // Time is up only if the user has actually been away (see stillInUse).
    if (!(await stillInUse(record))) {
      await chrome.storage.session.remove([UNLOCK_KEY, FILL_INDEX_KEY, PK_INDEX_KEY, FORM_INDEX_KEY]);
      return undefined;
    }
    const renewed = { ...record, until: Date.now() + record.minutes * 60_000 };
    await chrome.storage.session.set({ [UNLOCK_KEY]: renewed });
    return renewed;
  }
  return record;
}

// The computer's own lock screen locks the vault too, at once.
chrome.idle.onStateChanged.addListener((state) => {
  if (state === 'locked') void chrome.storage.session.remove([UNLOCK_KEY, FILL_INDEX_KEY, PK_INDEX_KEY, FORM_INDEX_KEY, 'kaipass.view']);
});

// Pages that showed "KaiPass is locked" are told the moment its logins become available again
// (the list is published right after an unlock), so they can show the accounts without a reload.
chrome.storage.session.onChanged.addListener((changes) => {
  const index = changes[FILL_INDEX_KEY];
  if (!index || index.oldValue !== undefined || index.newValue === undefined) return;
  void chrome.tabs.query({}).then((tabs) => {
    for (const t of tabs) if (t.id !== undefined) chrome.tabs.sendMessage(t.id, { type: 'unlocked' }).catch(() => {});
  });
});

async function entriesFor(host: string): Promise<FillEntry[]> {
  const all = ((await chrome.storage.session.get(FILL_INDEX_KEY))[FILL_INDEX_KEY] ?? []) as FillEntry[];
  const usage = await readUsage();
  const scored = all
    .map((e) => ({ e, score: itemScore(e.hosts, host, e.match), touched: lastTouched(usage, e.id, e.modified) }))
    .filter((x) => x.score > 0);
  // Closest address first; among those, the login used (or added) most recently; then by name.
  scored.sort((a, b) => b.score - a.score || b.touched - a.touched || a.e.title.localeCompare(b.e.title));
  return scored.map((x) => x.e);
}

/** The settings in force on `host` (global ones plus what the user turned off for that site). */
async function prefs(host = ''): Promise<InlinePrefs> {
  const got = await chrome.storage.local.get([INLINE_PREFS_KEY, SITE_RULES_KEY, NEVER_SAVE_KEY]);
  const base = { ...defaultInlinePrefs, ...(got[INLINE_PREFS_KEY] as Partial<InlinePrefs> | undefined) };
  return prefsFor(base, (got[SITE_RULES_KEY] ?? {}) as SiteRules, (got[NEVER_SAVE_KEY] ?? []) as string[], host);
}

declare const __KAIPASS_TEST__: boolean;

// ---- background sync ----

const SYNC_EVERY_MIN = 15;
/** Visiting a login page refreshes suggestions when the last sync is older than this. */
const STALE_MS = __KAIPASS_TEST__ ? 0 : 5 * 60_000;
let lastSync = 0;
let syncing: Promise<void> | undefined;

function syncSoon(): Promise<void> {
  syncing ??= (async () => {
    try {
      const record = await unlocked();
      if (record) await backgroundSync(record.password);
      lastSync = Date.now();
    } catch {
      /* offline or signed out: the next attempt will try again */
    } finally {
      syncing = undefined;
    }
  })();
  return syncing;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('sync', { periodInMinutes: SYNC_EVERY_MIN });
  // Right-click on any text box: fill it even where KaiPass did not recognise a login form.
  chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: FILL_MENU, title: 'Điền bằng KaiPass', contexts: ['editable'] }));
});
chrome.runtime.onStartup.addListener(() => chrome.alarms.create('sync', { periodInMinutes: SYNC_EVERY_MIN }));
chrome.alarms.onAlarm.addListener((a) => a.name === 'sync' && void syncSoon());

// ---- filling a box by hand ----

const FILL_MENU = 'kaipass-fill';
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== FILL_MENU || tab?.id === undefined) return;
  void chrome.tabs.sendMessage(tab.id, { type: 'manualFill' } satisfies Request, { frameId: info.frameId }).catch(() => {});
});
// The keyboard shortcut goes to every frame of the tab; the one holding the focus answers.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'manual-fill' || tab?.id === undefined) return;
  void chrome.tabs.sendMessage(tab.id, { type: 'manualFill' } satisfies Request).catch(() => {});
});

// ---- carrying a sign-in through its steps ----

/**
 * After the user picks a login on a page, the same tab may show more steps: a password box after
 * the username, then a code box. For a short while KaiPass fills those too, each kind once.
 */
interface Flow {
  id: string;
  until: number;
  did: { password?: boolean; otp?: boolean };
}
const FLOW_KEY = 'kaipass.flow';
const FLOW_FOR_MS = 2 * 60_000;

async function activeFlow(tabId: number): Promise<Flow | undefined> {
  const map = ((await chrome.storage.session.get(FLOW_KEY))[FLOW_KEY] ?? {}) as Record<string, Flow>;
  const flow = map[tabId];
  return flow && flow.until > Date.now() ? flow : undefined;
}

async function setFlow(tabId: number, flow: Flow): Promise<void> {
  const map = ((await chrome.storage.session.get(FLOW_KEY))[FLOW_KEY] ?? {}) as Record<string, Flow>;
  for (const [k, v] of Object.entries(map)) if (v.until <= Date.now()) delete map[k];
  map[tabId] = flow;
  await chrome.storage.session.set({ [FLOW_KEY]: map });
}

// ---- saving logins typed into pages ----

const PENDING_FOR_MS = 3 * 60_000;
/** Signing in with Google can take longer: choosing the account, its own two-step check. */
const SSO_PENDING_FOR_MS = 10 * 60_000;
const expired = (p: PendingSave) => Date.now() - p.at > (p.provider || p.card || p.address ? SSO_PENDING_FOR_MS : PENDING_FOR_MS);
type PendingMap = Record<string, PendingSave & { lastUsername?: string }>;

async function pendingMap(): Promise<PendingMap> {
  return ((await chrome.storage.session.get(PENDING_KEY))[PENDING_KEY] ?? {}) as PendingMap;
}

async function setPending(tabId: number, value: (PendingSave & { lastUsername?: string }) | undefined): Promise<void> {
  const map = await pendingMap();
  if (value) map[tabId] = value;
  else delete map[tabId];
  for (const [k, v] of Object.entries(map)) if (expired(v)) delete map[k];
  await chrome.storage.session.set({ [PENDING_KEY]: map });
}

/** Card boxes typed into payment frames, by tab, until the page's form is sent. Memory only. */
const framedCards = new Map<number, { parts: Partial<Record<'number' | 'name' | 'exp' | 'month' | 'year' | 'csc', string>>; at: number }>();
const FRAMED_FOR_MS = 10 * 60_000;

/** An address worth keeping: a street, and something more than a street. */
function cleanAddress(a: AddressToSave | undefined): AddressToSave | undefined {
  if (!a) return undefined;
  const out: AddressToSave = {};
  for (const [k, v] of Object.entries(a) as [keyof AddressToSave, unknown][]) {
    const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (t) out[k] = t;
  }
  return out.street && (out.city || out.region || out.postal || out.country || out.tel) ? out : undefined;
}

/** "•••• 1234 · 07/32": how the save card names a card, never with the whole number. */
const cardSub = (c: CardToSave) => `•••• ${c.number.slice(-4)}${c.exp ? ` · ${c.exp}` : ''}`;

async function neverSave(): Promise<string[]> {
  return ((await chrome.storage.local.get(NEVER_SAVE_KEY))[NEVER_SAVE_KEY] ?? []) as string[];
}

/** Decides whether a login typed into a page is new, a changed password, or already saved. */
/** `name`: the saved login's username, when the capture had none and is taken as that login. */
async function judge(host: string, username: string, password: string): Promise<{ prompt: PendingSave['prompt'] | null; id?: string; name?: string }> {
  if (!password || !(await prefs(host)).save) return { prompt: null };
  // "Sign in with Google" logins have no password to compare or update.
  const entries = (await entriesFor(host)).filter((e) => !e.sso || e.password);
  const same = entries.filter((e) => e.username.toLowerCase() === username.toLowerCase());
  if (same.some((e) => e.password === password)) return { prompt: null };
  // A username-less capture matching a saved password is also nothing new.
  if (!username && entries.some((e) => e.password === password)) return { prompt: null };
  if (same.length > 0) return { prompt: 'update', id: same[0].id };
  // Saved a moment ago with a generated password, before the username was typed: complete it.
  const nameless = entries.find((e) => !e.username && e.password === password);
  if (username && nameless) return { prompt: 'update', id: nameless.id };
  if (!username && entries.length === 1) return { prompt: 'update', id: entries[0].id, name: entries[0].username };
  return { prompt: 'new' };
}

async function handle(req: Request, sender: chrome.runtime.MessageSender): Promise<unknown> {
  // Only our own content script, running in a normal web page, may ask.
  if (sender.id !== chrome.runtime.id || !sender.tab?.id) return undefined;
  const host = hostOf(sender.url ?? '');

  const tabId = sender.tab.id;

  if (req.type === 'state') {
    const record = await unlocked();
    if (record && Date.now() - lastSync > STALE_MS) void syncSoon();
    const items = record && host ? await entriesFor(host) : [];
    const reply: StateReply = {
      flow: !!record && !!(await activeFlow(tabId)),
      locked: !record,
      host,
      prefs: await prefs(host),
      forms: record ? (((await chrome.storage.session.get(FORM_INDEX_KEY))[FORM_INDEX_KEY] ?? []) as FormEntry[]).map(({ values: _, ...choice }) => choice) : [],
      alias: host ? emailAlias(((await chrome.storage.local.get(ALIAS_KEY))[ALIAS_KEY] as string | undefined) ?? '', host) : '',
      items: items.map((e) => {
        const b = resolveOverride(brandData, e.logo) ?? brandFor(brandData, e.title, `https://${e.hosts[0] ?? host}`);
        return {
          id: e.id,
          title: e.title,
          username: e.username,
          hasOtp: !!e.otp,
          ...(e.sso ? { sso: e.sso } : {}),
          brand: b ? { bg: `#${b.hex}`, ink: inkOn(b.hex), path: b.path, letter: b.letter } : undefined,
        };
      }),
    };
    return reply;
  }

  if (req.type === 'fill' || req.type === 'flow') {
    const record = await unlocked();
    let id: string | undefined;
    if (req.type === 'fill') {
      id = req.id;
    } else {
      // The next step of a sign-in the user started in this tab: each kind of step once, so a
      // rejected password or code is never sent again on its own.
      const flow = await activeFlow(tabId);
      if (!flow || flow.did[req.want]) return { ok: false } satisfies FillReply;
      await setFlow(tabId, { ...flow, did: { ...flow.did, [req.want]: true } });
      id = flow.id;
    }
    // Only ever for a login saved for the site this frame is on.
    const entry = record && host ? (await entriesFor(host)).find((e) => e.id === id) : undefined;
    if (!record || !entry) return { ok: false } satisfies FillReply;
    let otp = '';
    if (entry.otp) {
      try {
        otp = await totp(parseOtp(entry.otp));
      } catch {
        /* a broken OTP secret should not block the password */
      }
    }
    // Using autofill counts as activity for the auto-lock timer.
    if (record.until !== null) {
      await chrome.storage.session.set({ [UNLOCK_KEY]: { ...record, until: Date.now() + record.minutes * 60_000 } });
    }
    if (req.type === 'fill') {
      void bumpUsage(entry.id);
      // The user picked this login: remember it for the steps that follow (see 'flow').
      if ((await prefs(host)).autoSubmit) await setFlow(tabId, { id: entry.id, until: Date.now() + FLOW_FOR_MS, did: {} });
    }
    return { ok: true, username: entry.username, password: entry.password, otp } satisfies FillReply;
  }

  if (req.type === 'form') {
    // A card or address the user picked in the page's list. Only to pages over HTTPS (or this
    // computer), since card numbers must not travel in the clear.
    const url = new URL(sender.url ?? 'https://invalid/');
    const safe = url.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(url.hostname);
    const record = await unlocked();
    if (!record || !safe) return { ok: false };
    const entry = (((await chrome.storage.session.get(FORM_INDEX_KEY))[FORM_INDEX_KEY] ?? []) as FormEntry[]).find((e) => e.id === req.id);
    if (!entry) return { ok: false };
    void bumpUsage(entry.id);
    return { ok: true, kind: entry.kind, values: entry.values };
  }

  if (req.type === 'flowStep') {
    const flow = await activeFlow(tabId);
    if (flow) await setFlow(tabId, { ...flow, did: { password: flow.did.password || req.password, otp: flow.did.otp || req.otp } });
    return undefined;
  }

  // ---- passkeys ----
  if (req.type === 'pkList' || req.type === 'pkSign' || req.type === 'pkCreate') {
    // Where the frame really is, from Chrome, never from the page.
    const frame = new URL(sender.url ?? 'https://invalid/');
    const rpId = (req.rpId || frame.hostname).toLowerCase();
    const allowed = /^https?:$/.test(frame.protocol) && rpIdAllowed(rpId, frame.hostname);
    const record = await unlocked();
    const mine = async () => (((await chrome.storage.session.get(PK_INDEX_KEY))[PK_INDEX_KEY] ?? []) as PasskeyEntry[]).filter((p) => p.passkey.rpId === rpId);

    if (req.type === 'pkList') {
      if (!allowed) return { locked: !record, has: false, bad: true, items: [] } satisfies PkListReply;
      if (!record) {
        const sites = ((await chrome.storage.local.get(PK_SITES_KEY))[PK_SITES_KEY] ?? []) as string[];
        return { locked: true, has: sites.includes(rpId), items: [] } satisfies PkListReply;
      }
      const usage = await readUsage();
      const items = (await mine())
        .filter((p) => req.allow.length === 0 || req.allow.includes(p.passkey.credentialId))
        .sort((a, b) => lastTouched(usage, b.id) - lastTouched(usage, a.id) || a.title.localeCompare(b.title))
        .map((p) => ({ id: p.id, title: p.title, username: p.username }));
      return { locked: false, has: items.length > 0, items } satisfies PkListReply;
    }

    if (!allowed) return { ok: false, error: 'bad' } satisfies PkReply;
    if (!record) return { ok: false, error: 'locked' } satisfies PkReply;

    if (req.type === 'pkSign') {
      const entry = (await mine()).find((p) => p.id === req.id);
      if (!entry) return { ok: false, error: 'failed' } satisfies PkReply;
      const a = await signWithPasskey(entry.passkey, { origin: frame.origin, challenge: req.challenge });
      void bumpUsage(entry.id);
      return { ok: true, result: { ...a, credentialId: entry.passkey.credentialId } } satisfies PkReply;
    }

    // A site lists the passkeys it already has for this user so that the same authenticator is
    // not registered twice.
    if ((await mine()).some((p) => req.exclude.includes(p.passkey.credentialId))) return { ok: false, error: 'exists' } satisfies PkReply;
    try {
      const made = await createPasskey({ rpId, origin: frame.origin, challenge: req.challenge, user: { id: req.user.id, name: (req.user.name || req.user.displayName).slice(0, 256) } });
      // In the vault first: a passkey the site knows about but KaiPass lost would lock the user out.
      await savePasskey(record.password, { origin: frame.origin, rpName: req.rpName.slice(0, 120), passkey: made.passkey });
      return { ok: true, result: { ...made.response, credentialId: made.passkey.credentialId } } satisfies PkReply;
    } catch {
      return { ok: false, error: 'failed' } satisfies PkReply;
    }
  }

  if (req.type === 'sawUsername') {
    if (!host || !req.username) return undefined;
    const prev = (await pendingMap())[tabId];
    await setPending(tabId, {
      ...(prev && prev.host === host ? prev : { host, origin: '', username: '', password: '', prompt: 'new' }),
      lastUsername: req.username.slice(0, 256),
      at: Date.now(),
    });
    return undefined;
  }

  if (req.type === 'captured') {
    if (!host || !(await unlocked())) return { prompt: null } satisfies SavePromptReply;
    const prev = (await pendingMap())[tabId];
    const username = (req.username || (prev?.host === host ? prev.lastUsername : '') || '').slice(0, 256);
    const password = req.password.slice(0, 1024);
    const verdict = await judge(host, username, password);
    if (!verdict.prompt) {
      await setPending(tabId, undefined);
      return { prompt: null } satisfies SavePromptReply;
    }
    await setPending(tabId, {
      host,
      origin: new URL(sender.url!).origin,
      username: username || verdict.name || '',
      password,
      prompt: verdict.prompt,
      id: verdict.id,
      at: Date.now(),
      lastUsername: username,
    });
    return { prompt: verdict.prompt, username: username || verdict.name || '', host } satisfies SavePromptReply;
  }

  if (req.type === 'sso') {
    // Where the user is signing in: the tab's page, also when the click was in Google's frame on it.
    const site = hostOf(sender.tab.url ?? sender.url ?? '');
    const account = (req.account ?? '').trim().slice(0, 256);
    if (!site) return undefined;
    if (providerOfHost(site)) {
      // On the provider's own sign-in page (this tab after a redirect, or a popup opened by the
      // site's tab): it only tells which account was chosen.
      if (!account) return undefined;
      const map = await pendingMap();
      for (const id of [tabId, sender.tab.openerTabId]) {
        const p = id !== undefined ? map[id] : undefined;
        if (p?.provider === req.provider && !expired(p)) await setPending(id!, { ...p, username: account, at: Date.now() });
      }
      return undefined;
    }
    if (!(await unlocked()) || !(await prefs(site)).save) return undefined;
    // Already saved for this site with this provider: nothing to ask.
    if ((await entriesFor(site)).some((e) => e.sso === req.provider)) return undefined;
    // The account used with this provider on other sites is the likely one here too.
    const all = ((await chrome.storage.session.get(FILL_INDEX_KEY))[FILL_INDEX_KEY] ?? []) as FillEntry[];
    const usage = await readUsage();
    const usual = all
      .filter((e) => e.sso === req.provider && e.username)
      .sort((a, b) => lastTouched(usage, b.id, b.modified) - lastTouched(usage, a.id, a.modified))[0]?.username;
    await setPending(tabId, {
      host: site,
      origin: new URL(sender.tab.url ?? sender.url!).origin,
      username: account || usual || '',
      password: '',
      provider: req.provider,
      prompt: 'new',
      at: Date.now(),
    });
    // The sign-in may happen in a popup or a frame, leaving this page where it is: let it ask
    // once the user is back.
    void chrome.tabs.sendMessage(tabId, { type: 'ssoWait' }, { frameId: 0 }).catch(() => {});
    return undefined;
  }

  if (req.type === 'cardPart') {
    // A box of a payment provider's frame: kept (in memory only) until the page's form is sent.
    const value = String(req.value ?? '').trim().slice(0, 120);
    if (!value || (req.part === 'number' && !luhnOk(digitsOf(value)))) return undefined;
    const prev = framedCards.get(tabId);
    const parts = prev && Date.now() - prev.at < FRAMED_FOR_MS ? prev.parts : {};
    framedCards.set(tabId, { parts: { ...parts, [req.part]: req.part === 'number' ? digitsOf(value) : value }, at: Date.now() });
    return undefined;
  }

  if (req.type === 'capturedForm') {
    // Saved for the page the user is on, also when the boxes sit in a frame.
    const site = hostOf(sender.tab.url ?? sender.url ?? '');
    if (!site || !(await unlocked()) || !(await prefs(site)).save) return { prompt: null } satisfies SavePromptReply;
    // What the form itself held, completed by the boxes typed into payment frames on the page.
    const framed = framedCards.get(tabId);
    const extra = framed && Date.now() - framed.at < FRAMED_FOR_MS ? framed.parts : {};
    const typed = req.card ?? {};
    const number = digitsOf(String(typed.number || extra.number || ''));
    const exp = normalExpiry(typed.exp || extra.exp || (extra.month && extra.year ? `${extra.month}/${extra.year}` : ''));
    const csc = String(typed.csc || extra.csc || '').trim();
    const holder = String(typed.name || extra.name || '').trim().slice(0, 120);
    const index = ((await chrome.storage.session.get(FORM_INDEX_KEY))[FORM_INDEX_KEY] ?? []) as FormEntry[];

    let card: CardToSave | undefined;
    let same: FormEntry | undefined;
    if (luhnOk(number)) {
      same = index.find((e) => e.kind === 'card' && e.values.number === number);
      // Already kept: ask only when the card was renewed (a new expiry).
      if (!same || (exp && normalExpiry(same.values.exp) !== exp)) {
        card = { number, exp: exp || undefined, csc: /^\d{3,4}$/.test(csc) ? csc : undefined, name: holder || undefined };
      }
      framedCards.delete(tabId);
    }
    let address = cleanAddress(req.address);
    if (address && index.some((e) => e.kind === 'address' && sameAddress(e.values, address!))) address = undefined;
    // Nothing new (a sign-in form sent on a page with frames lands here too): leave any pending
    // login question alone.
    if (!card && !address) return { prompt: null } satisfies SavePromptReply;
    const prompt = card && same ? 'update' : 'new';
    const title = card ? (same?.title ?? cardTitle(number)) : addressTitle(address!);
    await setPending(tabId, { host: site, origin: new URL(sender.tab.url ?? sender.url!).origin, username: title, password: '', card, address, prompt, id: card ? same?.id : undefined, at: Date.now() });
    // Sent from a frame: the page itself shows the question.
    if (sender.frameId) void chrome.tabs.sendMessage(tabId, { type: 'saveWait' }, { frameId: 0 }).catch(() => {});
    return { prompt, username: title, host: site, ...(card ? { card: cardSub(card) } : {}), ...(address ? { address: addressLine(address) } : {}) } satisfies SavePromptReply;
  }

  if (req.type === 'ssoUsed') {
    if (host && (await entriesFor(host)).some((e) => e.id === req.id && e.sso)) void bumpUsage(req.id);
    return undefined;
  }

  if (req.type === 'pendingSave') {
    const p = (await pendingMap())[tabId];
    if (!p || !(p.password || p.provider || p.card || p.address) || p.host !== host || expired(p) || !(await unlocked())) {
      return { prompt: null } satisfies SavePromptReply;
    }
    return {
      prompt: p.prompt,
      username: p.username,
      host: p.host,
      ...(p.provider ? { provider: p.provider } : {}),
      ...(p.card ? { card: cardSub(p.card) } : {}),
      ...(p.address ? { address: addressLine(p.address) } : {}),
    } satisfies SavePromptReply;
  }

  if (req.type === 'saveAnswer') {
    const p = (await pendingMap())[tabId];
    await setPending(tabId, undefined);
    if (!p || !(p.password || p.provider || p.card || p.address) || p.host !== host) return { ok: false };
    if (req.action === 'never') {
      const list = await neverSave();
      if (!list.includes(host)) await chrome.storage.local.set({ [NEVER_SAVE_KEY]: [...list, host] });
      return { ok: true };
    }
    if (req.action !== 'save') return { ok: true };
    const record = await unlocked();
    if (!record) return { ok: false };
    if (p.card || p.address) {
      const title = typeof req.username === 'string' && req.username.trim() ? req.username.trim().slice(0, 120) : p.username;
      // With a card, the address goes along unless the user unticked it.
      const address = p.address && (!p.card || req.withAddress !== false) ? p.address : undefined;
      await saveForm(record.password, {
        card: p.card ? { id: p.id, title, card: p.card } : undefined,
        address: address ? { title: p.card ? addressTitle(address) : title, address } : undefined,
      });
      return { ok: true };
    }
    let login = p;
    if (typeof req.username === 'string') {
      const username = req.username.trim().slice(0, 256);
      if (p.provider) {
        login = { ...p, username };
      } else if (username !== p.username) {
        // A name typed or changed in the card: work out again which login it is, so a different
        // account becomes a new login instead of overwriting the one the card was about.
        const verdict = await judge(host, username, p.password);
        if (!verdict.prompt) return { ok: true };
        login = { ...p, username, prompt: verdict.prompt, id: verdict.id };
      }
    }
    await saveLogin(record.password, login);
    return { ok: true };
  }

  if (req.type === 'open') {
    // Opens KaiPass in a small window bound to the tab the user was on, so they can unlock and
    // pick a login there.
    // Asked from "KaiPass is locked": the window is only there to unlock, and closes itself after.
    const justUnlock = !(await unlocked());
    await chrome.windows.create({
      url: chrome.runtime.getURL(`index.html?popup&tab=${sender.tab.id}${justUnlock ? '&unlock' : ''}`),
      type: 'popup',
      width: 420,
      height: 640,
      focused: true,
    });
    return { ok: true };
  }
  return undefined;
}

/**
 * A sign-in form usually navigates away right after it reports what was typed, so the next page
 * can ask for the pending save before that report is processed. Remember reports in flight per tab
 * so the question waits for them.
 */
const inFlight = new Map<number, Promise<unknown>>();

/**
 * The fingerprint prompt cannot run in the toolbar popup (the system dialog takes focus and the
 * popup closes), so it runs in a window of its own. That window closes as soon as the vault is
 * unlocked and asks for the popup back, so the user ends up where they started, unlocked.
 */
async function reopenPopup(tabId?: number): Promise<void> {
  // Let the fingerprint window finish closing; the popup needs the browser window in front.
  await new Promise((r) => setTimeout(r, 250));
  try {
    const tab = tabId !== undefined ? await chrome.tabs.get(tabId) : undefined;
    if (tab?.windowId !== undefined) {
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.action.openPopup({ windowId: tab.windowId });
    } else {
      await chrome.action.openPopup();
    }
  } catch {
    // Older Chrome, or the window is gone: the vault is unlocked, the toolbar icon opens it.
  }
}

chrome.runtime.onMessage.addListener((req: Request, sender, reply) => {
  if (req.type === 'reopenPopup') {
    // Only KaiPass's own pages may ask.
    if (sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL(''))) void reopenPopup(req.tabId);
    reply(undefined);
    return false;
  }
  const tabId = sender.tab?.id;
  let work: Promise<unknown>;
  if (req.type === 'pendingSave' && tabId !== undefined && inFlight.has(tabId)) {
    work = inFlight.get(tabId)!.then(() => handle(req, sender), () => handle(req, sender));
  } else {
    work = handle(req, sender);
  }
  if ((req.type === 'captured' || req.type === 'sawUsername' || req.type === 'sso' || req.type === 'capturedForm' || req.type === 'cardPart') && tabId !== undefined) {
    inFlight.set(tabId, work);
    void work.finally(() => inFlight.get(tabId) === work && inFlight.delete(tabId));
  }
  work.then(reply, () => reply(undefined));
  return true; // answer asynchronously
});
