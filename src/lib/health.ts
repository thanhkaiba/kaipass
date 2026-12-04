/**
 * Vault health: passwords that are weak, used for more than one account, unchanged for a long
 * time, or known from data breaches; and sites that offer two-step codes the item does not have.
 *
 * Everything is worked out on the device. The only thing that leaves it is the breach check, and
 * only when the user asks: it sends the first 5 characters of each password's SHA-1 hash to
 * Have I Been Pwned (k-anonymity), which answers with every leaked hash starting that way.
 */
import { getDomain } from 'tldts';
import type { Item, Vault } from './vault';

export type Issue = 'breached' | 'weak' | 'reused' | 'old' | 'no2fa';

export interface ItemHealth {
  item: Item;
  issues: Issue[];
  /** How many other accounts share this password. */
  reusedWith: number;
  /** When the current password was set (epoch ms). */
  since: number;
  /** Times it was seen in breaches, when checked. */
  breaches?: number;
}

export const OLD_AFTER_MS = 365 * 24 * 3600_000;

/** Some of the passwords seen most in breaches, plus Vietnamese favourites. */
const COMMON = new Set(
  (
    '123456 123456789 12345678 password qwerty 12345 1234567 111111 123123 abc123 1234567890 000000 iloveyou ' +
    'password1 qwerty123 1q2w3e4r admin welcome monkey dragon letmein football 654321 666666 888888 121212 ' +
    'sunshine princess master login passw0rd 1qaz2wsx zaq12wsx qwertyuiop asdfgh asdfghjkl matkhau anhyeuem ' +
    'emyeuanh yeuem123 123456a a123456 123qwe 112233 iloveu anhyeuem123 vietnam hanoi saigon 147258369 ' +
    '987654321 11111111 88888888 66666666 12341234 changeme secret'
  ).split(' '),
);

/** A rough guess of how many bits of guessing a password costs, with the usual human shortcuts discounted. */
export function strengthBits(password: string): number {
  if (!password) return 0;
  if (COMMON.has(password.toLowerCase())) return 0;
  let pool = 0;
  if (/[a-z]/.test(password)) pool += 26;
  if (/[A-Z]/.test(password)) pool += 26;
  if (/[0-9]/.test(password)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(password)) pool += 33;
  // Repeated characters and runs (aaaa, 1234, abcd) add almost nothing.
  let effective = 0;
  const chars = [...password];
  for (let i = 0; i < chars.length; i++) {
    const prev = chars[i - 1]?.charCodeAt(0);
    const cur = chars[i].charCodeAt(0);
    effective += prev === undefined || Math.abs(cur - prev) > 1 ? 1 : 0.25;
  }
  // A common password with a few characters added ("password123!") is still guessed early.
  const lower = password.toLowerCase();
  for (const c of COMMON) {
    if (c.length >= 5 && lower.includes(c)) {
      effective -= c.length * 0.75;
      break;
    }
  }
  return Math.max(0, effective) * Math.log2(Math.max(pool, 1));
}

export const isWeak = (password: string) => strengthBits(password) < 50;

/** Sites known to offer codes from an authenticator app (two-step sign-in), by registrable domain. */
const TWO_FACTOR = new Set(
  (
    'google.com youtube.com gmail.com github.com gitlab.com bitbucket.org atlassian.com facebook.com instagram.com ' +
    'x.com twitter.com microsoft.com live.com outlook.com office.com azure.com amazon.com aws.amazon.com ' +
    'dropbox.com discord.com reddit.com linkedin.com paypal.com tiktok.com slack.com zoom.us cloudflare.com ' +
    'digitalocean.com heroku.com npmjs.com docker.com notion.so figma.com openai.com chatgpt.com vercel.com ' +
    'netlify.com twitch.tv epicgames.com yahoo.com proton.me protonmail.com binance.com coinbase.com okx.com ' +
    'bybit.com kraken.com godaddy.com namecheap.com wordpress.com shopify.com stripe.com hubspot.com ' +
    'mailchimp.com canva.com trello.com asana.com jira.com salesforce.com adobe.com evernote.com pinterest.com ' +
    'snapchat.com tumblr.com mega.nz box.com backblaze.com linode.com vultr.com hetzner.com ovh.com ' +
    'oracle.com ibm.com sentry.io datadoghq.com newrelic.com pypi.org rubygems.org nuget.org jetbrains.com ' +
    'unity.com ea.com ubisoft.com nintendo.com playstation.com xbox.com battle.net blizzard.com roblox.com ' +
    'wise.com revolut.com mexc.com kucoin.com gate.io huobi.com htx.com bitget.com remitano.com'
  ).split(' '),
);

function siteOf(url: string): string {
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, '');
    return getDomain(host) ?? host;
  } catch {
    return '';
  }
}

/** Whether the item's site offers authenticator codes, so saving one in KaiPass would protect it more. */
export function offersTwoFactor(item: Item): boolean {
  if (!item.url) return false;
  const site = siteOf(item.url);
  let host = '';
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(item.url) ? item.url : `https://${item.url}`).hostname.replace(/^www\./, '');
  } catch {
    /* not an address */
  }
  return TWO_FACTOR.has(site) || TWO_FACTOR.has(host);
}

/** When the current password was set: the oldest saved version, going back, that still has it. */
export function passwordSince(vault: Vault, item: Item): number {
  let since = item.modified || item.created;
  for (const v of vault.history(item.id)) {
    if (v.password !== item.password) break;
    if (v.modified) since = v.modified;
  }
  return since;
}

/** Health of every login with a password (the bin left out). `breaches` maps a password to its breach count. */
export function vaultHealth(vault: Vault, breaches?: Map<string, number>, now = Date.now()): ItemHealth[] {
  const logins = vault.items().filter((i) => !i.trashed && i.type === 'login');
  const byPassword = new Map<string, number>();
  for (const i of logins) if (i.password) byPassword.set(i.password, (byPassword.get(i.password) ?? 0) + 1);
  return logins.map((item) => {
    const issues: Issue[] = [];
    const reusedWith = item.password ? (byPassword.get(item.password) ?? 1) - 1 : 0;
    const since = item.password ? passwordSince(vault, item) : 0;
    const seen = item.password ? breaches?.get(item.password) : undefined;
    if (seen) issues.push('breached');
    if (item.password && isWeak(item.password)) issues.push('weak');
    if (reusedWith > 0) issues.push('reused');
    if (item.password && since && now - since > OLD_AFTER_MS) issues.push('old');
    // Two-step sign-in for a "Sign in with Google" site is set at Google, not on the site.
    if (!item.otp && !item.signInWith && offersTwoFactor(item)) issues.push('no2fa');
    return { item, issues, reusedWith, since, breaches: seen };
  });
}

async function sha1Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

export const PWNED_RANGE = 'https://api.pwnedpasswords.com/range/';

/**
 * How many times each password appears in Have I Been Pwned's list (0 when never). Only the first
 * five hex characters of each password's SHA-1 leave the device; padding hides how many matches
 * a prefix has.
 */
export async function checkBreaches(passwords: string[], fetcher: typeof fetch = fetch): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const byPrefix = new Map<string, { password: string; rest: string }[]>();
  for (const p of new Set(passwords.filter(Boolean))) {
    const hash = await sha1Hex(p);
    const list = byPrefix.get(hash.slice(0, 5)) ?? [];
    list.push({ password: p, rest: hash.slice(5) });
    byPrefix.set(hash.slice(0, 5), list);
  }
  for (const [prefix, wanted] of byPrefix) {
    const res = await fetcher(`${PWNED_RANGE}${prefix}`, { headers: { 'Add-Padding': 'true' } });
    if (!res.ok) throw new Error(`Không kiểm tra được (mã ${res.status})`);
    const counts = new Map<string, number>();
    for (const line of (await res.text()).split('\n')) {
      const [rest, n] = line.trim().split(':');
      if (rest && n) counts.set(rest.toUpperCase(), Number(n));
    }
    for (const w of wanted) out.set(w.password, counts.get(w.rest) ?? 0);
  }
  return out;
}
