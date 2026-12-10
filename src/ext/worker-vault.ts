/**
 * Vault changes made by the background worker (saving a login from a web page, syncing with
 * Drive while no KaiPass window is open). It opens this device's copy with the master password the
 * user unlocked with, makes the change, saves, syncs, and publishes the new fill index.
 */
import { Session, storedMeta } from '../lib/session';
import type { ItemDraft } from '../lib/vault';
import type { Provider } from '../lib/sso';
import { cleanupExpiredShares } from '../lib/share';
import { keepPasskey, type PasskeyToKeep } from '../lib/passkeyKeep';
import { writeFillIndex } from './browser';
import { BUMP_KEY, type AddressToSave, type CardToSave } from './match';
import { ADDRESS_FIELDS, groupDigits } from '../lib/forms';

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs vault work one job at a time: two jobs opening the same copy at once would each save
 * their own version and the later one would undo the earlier.
 */
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

/** `work` returns true when it changed the vault, so open pages and the fill index catch up. */
function withSession(password: string, work: (s: Session) => Promise<boolean>): Promise<boolean> {
  return exclusive(async () => {
    const session = await Session.unlock(password);
    try {
      const changed = await work(session);
      if (changed) {
        await writeFillIndex(session.vault);
        await chrome.storage.session.set({ [BUMP_KEY]: Date.now() });
      }
      return changed;
    } finally {
      session.close();
    }
  });
}

/**
 * Keeps a new passkey: on the login already saved for that site and username when there is one
 * without a passkey, otherwise on a new login.
 */
export async function savePasskey(password: string, p: PasskeyToKeep): Promise<void> {
  await withSession(password, async (session) => {
    if (!keepPasskey(session.vault, p)) return false;
    await session.commit();
    await session.sync();
    return true;
  });
}

export interface LoginToSave {
  id?: string;
  host: string;
  origin: string;
  username: string;
  password: string;
  /** Signed into with Google, Facebook…: kept as that, without a password. */
  provider?: Provider;
}

export async function saveLogin(password: string, login: LoginToSave): Promise<void> {
  await withSession(password, async (session) => {
    const existing = login.id ? session.vault.item(login.id) : undefined;
    const draft: ItemDraft = existing
      ? { ...existing, password: login.password, username: existing.username || login.username }
      : {
          type: 'login',
          title: login.host,
          username: login.username,
          password: login.password,
          url: login.origin,
          notes: '',
          otp: '',
          fields: [],
          tags: [],
          favorite: false,
          folderId: '',
          ...(login.provider ? { signInWith: login.provider } : {}),
        };
    session.vault.upsert(draft);
    await session.commit();
    await session.sync();
    return true;
  });
}

const EXPIRY_FIELD = /hết hạn|het han|expir/i;
const CSC_FIELD = /cvv|cvc|csc|mã bảo mật/i;
const HOLDER_FIELD = /chủ thẻ|chu the|holder|name on card/i;

/**
 * Keeps what a payment or address form held, in one save: a new "Thẻ" item (or the new expiry on
 * the one saved), and a new address item.
 */
export async function saveForm(password: string, f: { card?: { id?: string; title: string; card: CardToSave }; address?: { title: string; address: AddressToSave } }): Promise<void> {
  await withSession(password, async (session) => {
    const c = f.card;
    const existing = c?.id ? session.vault.item(c.id) : undefined;
    if (c && existing) {
      const fields = existing.fields.map((x) => ({ ...x }));
      const set = (re: RegExp, name: string, value: string | undefined, secret: boolean) => {
        if (!value) return;
        const field = fields.find((x) => re.test(x.name));
        if (field) field.value = value;
        else fields.push({ name, value, secret });
      };
      set(EXPIRY_FIELD, 'Hết hạn', c.card.exp, false);
      set(CSC_FIELD, 'CVV', c.card.csc, true);
      if (!fields.some((x) => HOLDER_FIELD.test(x.name) && x.value)) set(HOLDER_FIELD, 'Chủ thẻ', c.card.name, false);
      session.vault.upsert({ ...existing, fields });
    } else if (c) {
      session.vault.upsert({
        ...blank('card', c.title),
        fields: [
          { name: 'Chủ thẻ', value: c.card.name ?? '', secret: false },
          { name: 'Số thẻ', value: groupDigits(c.card.number), secret: true },
          { name: 'Hết hạn', value: c.card.exp ?? '', secret: false },
          { name: 'CVV', value: c.card.csc ?? '', secret: true },
          { name: 'PIN', value: '', secret: true },
        ],
      });
    }
    if (f.address) {
      const a = f.address.address;
      session.vault.upsert({
        ...blank('identity', f.address.title),
        fields: ADDRESS_FIELDS.filter(([k]) => a[k]).map(([k, name]) => ({ name, value: a[k]!, secret: false })),
      });
    }
    await session.commit();
    await session.sync();
    return true;
  });
}

const blank = (type: ItemDraft['type'], title: string): ItemDraft => ({
  type,
  title,
  username: '',
  password: '',
  url: '',
  notes: '',
  otp: '',
  fields: [],
  tags: [],
  favorite: false,
  folderId: '',
});

/** Pulls changes from Drive. Returns false when there was nothing to do or no way to reach Drive. */
export async function backgroundSync(password: string): Promise<boolean> {
  // Opening the vault costs about a second of key derivation; skip it for device-only vaults.
  if ((await storedMeta())?.mode !== 'drive') return false;
  return withSession(password, async (session) => {
    const before = session.meta.rev;
    await session.sync();
    if (session.drive) await cleanupExpiredShares(session.drive).catch(() => {});
    return session.meta.rev !== before;
  });
}
