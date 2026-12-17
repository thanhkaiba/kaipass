/**
 * Content script: runs in every web page and frame. It adds the KaiPass button to login fields,
 * shows the list of matching logins, and a suggestion card on login pages.
 *
 * It holds no secrets of its own. It asks the background worker for the logins that match this
 * frame (titles and usernames only) and, once the user clicks one, for that login's credentials.
 * Everything it draws lives in a closed shadow root so the page cannot read or restyle it, and it
 * only acts on real (trusted) clicks and key presses.
 */
import { defaultGen, generatePassword } from '../lib/generator';
import { digitsOf, luhnOk, normalExpiry, splitExpiry } from '../lib/forms';
import { fillPage } from './fill';
import { PROVIDERS, providerOfButton, providerOfHost, type Provider } from '../lib/sso';
import type { AddressToSave, CardToSave, FillReply, FormChoice, FormValues, PasskeyChoice, PkListReply, PkReply, Request, SavePromptReply, StateReply, SuggestItem } from './match';

declare const __KAIPASS_TEST__: boolean;

(() => {
  if ((window as unknown as { __kaipass?: boolean }).__kaipass) return;
  (window as unknown as { __kaipass?: boolean }).__kaipass = true;
  const isTop = window === window.top;

  const ask = async <T>(req: Request): Promise<T | undefined> => {
    try {
      return (await chrome.runtime.sendMessage(req)) as T;
    } catch {
      return undefined; // extension reloaded or removed; stay quiet
    }
  };

  // ---- recognising login fields ----

  const OTP_WORDS = /otp|totp|2fa|mfa|one-?time|verif|authenticator|security.?code|passcode|(^|[^a-z])code/;
  const PASSWORD_WORDS = /password|passwd|pwd|mat.?khau/;
  /**
   * A box that says it is for the password, whatever its name: Okta (and sites built on it) call
   * the password box "credentials.passcode", the same name as its code box.
   */
  const saysPassword = (el: HTMLInputElement) =>
    el.autocomplete === 'current-password' ||
    el.autocomplete === 'new-password' ||
    PASSWORD_WORDS.test(fold(`${el.labels?.[0]?.textContent ?? ''} ${el.getAttribute('aria-label') ?? ''} ${el.placeholder}`));
  /** A box for a one-time code (not a password box whose name happens to say "passcode"). */
  const codeBox = (el: HTMLInputElement) =>
    el.autocomplete === 'one-time-code' || (!(kind(el) === 'password' && saysPassword(el)) && OTP_WORDS.test(hint(el)));
  const USER_WORDS = /user|email|e-mail|login|account|identifier|(^|[^a-z])id($|[^a-z])/;
  const kind = (el: HTMLInputElement) => (el.getAttribute('type') ?? 'text').toLowerCase();
  const textLike = (el: HTMLInputElement) => ['text', 'email', 'tel', 'number', ''].includes(kind(el));
  const hint = (el: HTMLInputElement) =>
    [el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute('aria-label') ?? ''].join(' ').toLowerCase();
  const visible = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return r.width > 20 && r.height > 10 && getComputedStyle(el).visibility !== 'hidden';
  };
  const passwordFields = () =>
    Array.from(document.querySelectorAll<HTMLInputElement>('input[type=password]')).filter(
      (el) => visible(el) && el.autocomplete !== 'new-password',
    );

  type FieldRole = 'username' | 'password' | 'otp' | 'newpassword';

  // ---- fields that set a new password (sign-up, change or reset password) ----

  const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const NEW_WORDS = /new|moi($|[^a-z])|create|choose/;
  const CONFIRM_WORDS = /confirm|repeat|retype|again|verify|re-?enter|nhap.?lai|xac.?nhan|pass(word)?.?2/;
  const CURRENT_WORDS = /current|old|existing|hien.?tai|(^|[^a-z])cu($|[^a-z])/;
  const SIGNUP_WORDS = /sign.?up|register|create.?account|new.?account|join|dang.?ky|tao.?tai.?khoan|reset.{0,20}pass|change.{0,20}pass|update.{0,20}pass|new.{0,20}pass|forgot.{0,20}pass|set.{0,20}pass|pass(word)?.{0,20}(reset|change|update|set|moi|doi)|doi.?mat.?khau|dat.?lai/;

  /** Whether a form with a single password box is for making an account or a new password. */
  function looksLikeSignup(el: HTMLInputElement): boolean {
    const form = el.form;
    const labels = form
      ? Array.from(form.querySelectorAll<HTMLElement>('button, input[type=submit], [role=button]')).map((b) => `${b.textContent ?? ''} ${(b as HTMLInputElement).value ?? ''}`)
      : [];
    if (!form) {
      let box: HTMLElement | null = el.parentElement;
      for (let d = 0; box && d < 6; d++, box = box.parentElement) {
        const btns = box.querySelectorAll<HTMLElement>('button, input[type=submit], [role=button]');
        if (btns.length) {
          for (const b of btns) labels.push(`${b.textContent ?? ''} ${(b as HTMLInputElement).value ?? ''}`);
          break;
        }
      }
    }
    const pageCtx = `${document.title} ${(document.querySelector('h1, h2') as HTMLElement)?.textContent ?? ''}`;
    return SIGNUP_WORDS.test(fold([form?.getAttribute('action') ?? '', form?.id ?? '', form?.className ?? '', form?.getAttribute('name') ?? '', location.pathname, ...labels, pageCtx].join(' ')));
  }

  /**
   * The boxes a newly generated password belongs in (the new password and its confirmation), given
   * one of them. Empty when `el` is a box for a password the user already has.
   */
  function newPasswordFields(el: HTMLInputElement): HTMLInputElement[] {
    if (kind(el) !== 'password') return [];
    const h = (i: HTMLInputElement) => fold(hint(i));
    const all = Array.from((el.form ?? document).querySelectorAll<HTMLInputElement>('input[type=password]')).filter(
      (i) => visible(i) && !i.disabled && !i.readOnly && !codeBox(i),
    );
    const isCurrent = (i: HTMLInputElement) => i.autocomplete === 'current-password' || CURRENT_WORDS.test(h(i));
    const isNew = (i: HTMLInputElement) => i.autocomplete === 'new-password' || NEW_WORDS.test(h(i));
    const isConfirm = (i: HTMLInputElement) => CONFIRM_WORDS.test(h(i));
    let fresh: HTMLInputElement[];
    if (all.length === 1) {
      fresh = !isCurrent(all[0]) && (isNew(all[0]) || looksLikeSignup(all[0])) ? all : [];
    } else if (all.length === 2) {
      const [a, b] = all;
      if (isCurrent(a)) fresh = [b];
      else if (isConfirm(b) || isNew(a)) fresh = all; // password + confirmation
      else if (isNew(b)) fresh = [b]; // current + new
      else fresh = all;
    } else {
      // Usually: current, new, confirmation.
      fresh = all.some(isCurrent) || !isNew(all[0]) ? all.filter((i, n) => !isCurrent(i) && (n > 0 || isNew(i))) : all;
    }
    return fresh.includes(el) ? fresh : [];
  }

  function roleOf(el: EventTarget | null): FieldRole | null {
    if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly || !visible(el)) return null;
    const h = hint(el);
    if (el.autocomplete === 'one-time-code' || ((textLike(el) || kind(el) === 'password') && codeBox(el) && !USER_WORDS.test(h))) {
      return 'otp';
    }
    if (kind(el) === 'password') {
      if (newPasswordFields(el).length) return 'newpassword';
      return el.autocomplete === 'new-password' ? null : 'password';
    }
    if (!textLike(el)) return null;
    if (el.autocomplete === 'username') return 'username';
    if (USER_WORDS.test(h) || kind(el) === 'email') {
      // A username box counts when the page also asks for a password, or on a short sign-in step.
      const formInputs = el.form ? el.form.querySelectorAll('input:not([type=hidden])').length : 99;
      if (passwordFields().length > 0 || formInputs <= 3) return 'username';
    }
    return null;
  }

  // ---- payment and address forms ----

  type CardPart = 'number' | 'name' | 'exp' | 'month' | 'year' | 'csc';
  type AddressPart = 'name' | 'street' | 'street2' | 'city' | 'region' | 'postal' | 'country' | 'tel' | 'email';
  const CARD_AUTO: Record<string, CardPart> = { 'cc-number': 'number', 'cc-name': 'name', 'cc-exp': 'exp', 'cc-exp-month': 'month', 'cc-exp-year': 'year', 'cc-csc': 'csc' };
  const ADDRESS_AUTO: Record<string, AddressPart> = {
    name: 'name',
    'street-address': 'street',
    'address-line1': 'street',
    'address-line2': 'street2',
    'address-level2': 'city',
    'address-level1': 'region',
    'postal-code': 'postal',
    country: 'country',
    'country-name': 'country',
    tel: 'tel',
    'tel-national': 'tel',
    email: 'email',
  };
  /** The last word of autocomplete ("shipping street-address" → street-address). */
  const autoToken = (el: HTMLInputElement | HTMLSelectElement) => (el.getAttribute('autocomplete') ?? '').trim().toLowerCase().split(/\s+/).pop() ?? '';
  /**
   * The words written next to a box: its <label>, or the short text just before it (forms laid out
   * as "Expiration Date: [07] [2032]" with no label element, as Apple's payment page is).
   */
  function nearbyLabel(el: HTMLElement): string {
    const own = (el as HTMLInputElement).labels?.[0]?.textContent ?? '';
    if (own.trim()) return own;
    const by = el.getAttribute('aria-labelledby');
    if (by) return by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    let n: HTMLElement | null = el;
    for (let d = 0; n && d < 4; d++, n = n.parentElement) {
      const before = n.previousElementSibling as HTMLElement | null;
      // A neighbour that is itself a box (the month list next to the year list): look further out.
      if (!before || before.matches('input, select, textarea') || before.querySelector('input, select, textarea')) continue;
      const text = (before.textContent ?? '').trim();
      if (text) return text.length <= 40 ? text : '';
    }
    return '';
  }
  const boxHint = (el: HTMLInputElement | HTMLSelectElement) =>
    fold([el.name, el.id, el.getAttribute('placeholder') ?? '', el.getAttribute('aria-label') ?? '', nearbyLabel(el)].join(' '));
  /** A list of months (1–12) or of years, whatever its options say. */
  function dateSelect(el: HTMLSelectElement): 'month' | 'year' | null {
    const nums = Array.from(el.options, (o) => Number((o.value || o.text).trim())).filter((n) => Number.isInteger(n) && n > 0);
    if (nums.length >= 12 && nums.every((n) => n <= 12)) return 'month';
    if (nums.length >= 4 && nums.every((n) => (n >= 2000 && n <= 2100) || (n >= 20 && n <= 99))) return 'year';
    return null;
  }

  function cardPart(el: Element): CardPart | null {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return null;
    if (el instanceof HTMLInputElement && !['text', 'tel', 'number', ''].includes(kind(el)) && kind(el) !== 'password') return null;
    const auto = CARD_AUTO[autoToken(el)];
    if (auto) return auto;
    const h = boxHint(el);
    if (/card.?num|cardnumber|ccnum|cc.?number|so.?the/.test(h)) return 'number';
    if (/cvv|cvc|csc|security.?code|card.?code|verification.?(code|number|value)|ma.?bao.?mat/.test(h)) return 'csc';
    // "Expiration Date" over two lists: which is the month and which the year shows in their options.
    if (el instanceof HTMLSelectElement && /exp|valid|het.?han|month|year|thang|nam/.test(h)) {
      const which = dateSelect(el);
      if (which) return which;
    }
    if (/exp.{0,10}month|card.?month/.test(h)) return 'month';
    if (/exp.{0,10}year|card.?year/.test(h)) return 'year';
    if (/expir|exp.?date|mm.?\/?.?yy|het.?han/.test(h)) return 'exp';
    if (/card.?holder|name.?on.?card|cc.?name|chu.?the/.test(h)) return 'name';
    return null;
  }

  function addressPart(el: Element): AddressPart | null {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) return null;
    if (el instanceof HTMLInputElement && !['text', 'tel', 'email', 'number', 'search', ''].includes(kind(el))) return null;
    const auto = ADDRESS_AUTO[(el.getAttribute('autocomplete') ?? '').trim().toLowerCase().split(/\s+/).pop() ?? ''];
    if (auto) return auto;
    // Its name and id, or else the words beside it ("Address Line 1:", "City/Town:").
    const own = fold([el.getAttribute('name') ?? '', el.id, el.getAttribute('placeholder') ?? ''].join(' '));
    const h = `${own} ${fold(nearbyLabel(el))}`;
    if (/e-?mail|ip.?address|web|url/.test(h)) return el instanceof HTMLInputElement && kind(el) === 'email' ? 'email' : null;
    if (/address.?(line)?.?2|street.?2|dia.?chi.?2|apartment|suite|can.?ho/.test(h)) return 'street2';
    if (/street|address|dia.?chi/.test(h)) return 'street';
    if (/postal|zip|post.?code|buu.?chinh/.test(h)) return 'postal';
    if (/country|quoc.?gia/.test(h)) return 'country';
    if (/state|province|region|tinh/.test(h)) return 'region';
    if (/city|town|suburb|locality|thanh.?pho|quan.?huyen/.test(h)) return 'city';
    if (/phone|mobile|(^|[^a-z])tel|dien.?thoai|sdt/.test(h)) return 'tel';
    if (/full.?name|ho.?(va.?)?ten|recipient|nguoi.?nhan/.test(h)) return 'name';
    return null;
  }

  /** A box in a card or address form. Name, phone and email boxes count only next to a street box. */
  function formKindOf(el: EventTarget | null): 'card' | 'address' | null {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || el.disabled || el.readOnly || !visible(el)) return null;
    if (el instanceof HTMLInputElement && cardPart(el)) return 'card';
    const part = addressPart(el);
    if (!part) return null;
    if (part === 'street') return 'address';
    const scope: ParentNode = el.form ?? document;
    return Array.from(scope.querySelectorAll('input, textarea')).some((i) => addressPart(i) === 'street') ? 'address' : null;
  }

  /** An email box on a page for making an account: where a site-only email address helps. */
  function signupEmailBox(el: EventTarget | null): boolean {
    if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly || !visible(el)) return false;
    if (kind(el) !== 'email' && !/e-?mail/.test(hint(el))) return false;
    const fresh = Array.from((el.form ?? document).querySelectorAll<HTMLInputElement>('input[type=password]')).some((i) => visible(i) && roleOf(i) === 'newpassword');
    return fresh || looksLikeSignup(el);
  }

  const hasLoginFields = () =>
    passwordFields().length > 0 ||
    Array.from(document.querySelectorAll('input')).some((el) => roleOf(el) !== null);

  // ---- "Sign in with Google / Facebook…" buttons ----

  const SSO_SELECTOR = 'button, a[href], [role=button], [role=link], input[type=button], input[type=submit]';
  /** A cheap first look, so pages with thousands of links cost little. */
  const SSO_HINT = /google|facebook|fb|apple|microsoft|outlook|office|github|twitter|zalo|\bx\b/i;
  const ssoAttrs = (b: HTMLElement) => `${b.id} ${typeof b.className === 'string' ? b.className : ''} ${b.getAttribute('data-provider') ?? ''}`;
  /** What a button says: its words, its accessible name, its logo's alt text (each once). */
  const ssoLabel = (b: HTMLElement) =>
    [...new Set([b.innerText || b.textContent || '', (b as HTMLInputElement).value ?? '', b.getAttribute('aria-label') ?? '', b.title, ...Array.from(b.querySelectorAll('img[alt]'), (i) => i.getAttribute('alt') ?? '')].map((t) => (t ?? '').replace(/\s+/g, ' ').trim()))]
      .filter(Boolean)
      .join(' ');
  const ssoOf = (b: HTMLElement): Provider | undefined => {
    const href = b.getAttribute('href') ?? '';
    if (!SSO_HINT.test(`${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''} ${href} ${ssoAttrs(b)} ${b.querySelector('img[alt]')?.getAttribute('alt') ?? ''}`)) return undefined;
    return providerOfButton(ssoLabel(b), href, ssoAttrs(b));
  };
  interface SsoButton {
    el: HTMLElement;
    provider: Provider;
    /** The provider's own frame (Google's button): it cannot be pressed for the user. */
    frame?: boolean;
  }
  function ssoButtons(): SsoButton[] {
    const out: SsoButton[] = [];
    const all = document.querySelectorAll<HTMLElement>(SSO_SELECTOR);
    for (let i = 0; i < all.length && i < 2000; i++) {
      const p = ssoOf(all[i]);
      if (p && visible(all[i])) out.push({ el: all[i], provider: p });
    }
    for (const f of document.querySelectorAll<HTMLIFrameElement>('iframe[src*="accounts.google.com/gsi/"], iframe[src*="facebook.com/"][src*="login_button"]')) {
      if (visible(f)) out.push({ el: f, provider: f.src.includes('google.com') ? 'google' : 'facebook', frame: true });
    }
    return out;
  }
  const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  /** On a provider's account chooser: the account the click was on. */
  function accountNear(t: Element): string {
    const tagged = t.closest('[data-email], [data-identifier]');
    const named = tagged?.getAttribute('data-email') || tagged?.getAttribute('data-identifier');
    if (named?.trim()) return named.trim();
    let n: Element | null = t;
    for (let d = 0; n && d < 5; d++, n = n.parentElement) {
      const text = (n as HTMLElement).innerText ?? n.textContent ?? '';
      if (text.length > 300) break;
      const m = text.match(EMAIL);
      if (m) return m[0];
    }
    return '';
  }

  // ---- drawing ----

  const host = document.createElement('kaipass-ui');
  host.setAttribute(
    'style',
    'all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; z-index: 2147483647 !important;',
  );
  const root = host.attachShadow({ mode: __KAIPASS_TEST__ ? 'open' : 'closed' });
  root.innerHTML = `
<style>
  :host { color-scheme: light dark; }
  * { box-sizing: border-box; font: 14px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }
  .badge { position: fixed; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 6px;
    background: #2f6bff; display: none; cursor: pointer; box-shadow: 0 1px 3px rgb(0 0 0 / 30%); }
  .badge svg { width: 100%; height: 100%; display: block; }
  .panel { position: fixed; display: none; min-width: 260px; max-width: 360px; max-height: 320px; overflow: auto;
    padding: 6px; border-radius: 10px; background: #fff; color: #1b2030; border: 1px solid #d9dee8;
    box-shadow: 0 10px 28px rgb(0 0 0 / 22%); }
  .toast, .save, .pk { position: fixed; top: 12px; right: 12px; width: 320px; display: none; padding: 10px; border-radius: 12px;
    background: #fff; color: #1b2030; border: 1px solid #d9dee8; box-shadow: 0 10px 28px rgb(0 0 0 / 22%); }
  /* Sign-in suggestions sit at the top centre, where the eye already is; save prompts stay in the corner. */
  .toast, .pk { right: auto; left: 50%; transform: translateX(-50%); width: 340px; max-width: calc(100vw - 24px); }
  .toast.corner { left: auto; right: 12px; transform: none; }
  .pk .buttons { padding-top: 6px; }
  .head { display: flex; align-items: center; gap: 8px; padding: 2px 4px 8px; font-weight: 600; }
  .head .logo { width: 20px; height: 20px; border-radius: 5px; background: #2f6bff; flex: none; }
  .head .logo svg { width: 20px; height: 20px; display: block; }
  .head .grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .head .sub { font-weight: 400; color: #5d667a; font-size: 12px; }
  button { cursor: pointer; }
  .row { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px; border: 0; border-radius: 8px;
    background: transparent; color: inherit; text-align: left; }
  .row:hover, .row:focus-visible { background: #e9f0ff; outline: none; }
  .avatar { width: 30px; height: 30px; flex: none; display: grid; place-items: center; border-radius: 8px;
    background: #eef1f6; color: #2f6bff; font-weight: 700; }
  .gen { display: flex; align-items: center; gap: 6px; margin: 0 4px 8px; padding: 8px 6px 8px 10px; border-radius: 8px; background: #eef1f6; }
  .gen .pw { flex: 1; min-width: 0; font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; user-select: all; }
  .gen .again { flex: none; width: 28px; height: 28px; border: 0; border-radius: 6px; background: transparent; color: #5d667a; font-size: 16px; line-height: 1; }
  .gen .again:hover { background: #dfe5ef; }
  .wide { display: block; width: calc(100% - 8px); margin: 0 4px 4px; padding: 9px 12px; border: 0; border-radius: 8px; background: #2f6bff; color: #fff; font-weight: 600; }
  .avatar.brand { font-size: 12px; box-shadow: inset 0 0 0 1px rgb(127 127 127 / 18%); }
  .avatar.brand svg { width: 17px; height: 17px; display: block; }
  .text { display: flex; flex-direction: column; min-width: 0; }
  .title, .user { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .title { font-weight: 600; }
  .user { font-size: 12px; color: #5d667a; }
  .note { padding: 8px; color: #5d667a; }
  .action { margin: 4px 8px 6px; padding: 7px 12px; border: 0; border-radius: 8px; background: #2f6bff; color: #fff; font-weight: 600; }
  .x { margin-left: auto; width: 26px; height: 26px; border: 0; border-radius: 6px; background: transparent; color: #5d667a; font-size: 18px; line-height: 1; }
  .x:hover { background: #eef1f6; }
  .toast .list { max-height: 340px; overflow: auto; }
  .more { width: 100%; margin-top: 4px; padding: 8px; border: 0; border-radius: 8px; background: transparent; color: #2f6bff; font-weight: 600; }
  .more:hover { background: #e9f0ff; }
  .who { margin: 0 4px 10px; padding: 8px 10px; border-radius: 8px; background: #eef1f6; }
  .who { display: block; }
  .who .user { font-size: 13px; }
  .who-label { font-size: 11px; color: #5d667a; margin-bottom: 2px; }
  .who-name { display: block; width: 100%; margin: 0 0 4px; padding: 6px 8px; border: 1px solid #d9dee8; border-radius: 6px;
    background: #fff; color: #1b2030; font: 600 14px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }
  .also { display: flex; gap: 6px; align-items: flex-start; margin-top: 6px; font-size: 12px; color: #5d667a; cursor: pointer; }
  .also input { margin: 2px 0 0; }
  .who-name:focus { outline: 2px solid #2f6bff; outline-offset: -1px; border-color: transparent; }
  .buttons { display: flex; gap: 6px; flex-wrap: wrap; padding: 0 4px 2px; }
  .buttons .action { margin: 0; }
  .ghost { padding: 7px 12px; border: 1px solid #d9dee8; border-radius: 8px; background: transparent; color: #1b2030; }
  .link { padding: 7px 4px; border: 0; background: transparent; color: #5d667a; font-size: 12px; }
  .hint { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); display: none; max-width: calc(100vw - 24px);
    padding: 10px 14px; border-radius: 10px; background: #1b2030; color: #fff; box-shadow: 0 10px 28px rgb(0 0 0 / 30%); }
  .hint b { font: 600 15px/1.3 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 1px; }
  .ring { position: fixed; display: none; border: 3px solid #2f6bff; border-radius: 10px; box-shadow: 0 0 0 5px rgb(47 107 255 / 25%); pointer-events: none; }
  .section { padding: 6px 8px 2px; font-size: 11px; font-weight: 600; color: #5d667a; text-transform: uppercase; letter-spacing: .4px; }
  .alias { font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
  @media (prefers-color-scheme: dark) {
    .panel, .toast, .save, .pk { background: #1b1f2a; color: #e8ebf2; border-color: #323a4c; }
    .ghost { color: #e8ebf2 !important; border-color: #323a4c !important; }
    .who { background: #242a38 !important; }
    .who-name { background: #1b1f2a; color: #e8ebf2; border-color: #323a4c; }
    .who-label { color: #9aa3b8; }
    .row:hover, .row:focus-visible { background: #1f2d4a; }
    .avatar:not(.brand) { background: #242a38; color: #6a9cf5; }
    .gen { background: #242a38; }
    .gen .again { color: #9aa3b8; }
    .gen .again:hover { background: #323a4c; }
    .user, .note, .head .sub, .x { color: #9aa3b8; }
    .x:hover { background: #242a38; }
  }
</style>
<button class="badge" part="badge" title="KaiPass" aria-label="KaiPass"></button>
<div class="panel" role="listbox" aria-label="KaiPass"></div>
<div class="toast" role="dialog" aria-label="KaiPass"></div>
<div class="save" role="dialog" aria-label="Lưu vào KaiPass"></div>
<div class="pk" role="dialog" aria-label="Passkey"></div>
<div class="hint" role="status"></div>
<div class="ring"></div>`;
  const LOGO = `<svg viewBox="0 0 512 512" aria-hidden="true"><rect x="116" y="126" width="280" height="260" rx="36" fill="none" stroke="#fff" stroke-width="34"/><circle cx="256" cy="256" r="58" fill="none" stroke="#fff" stroke-width="34"/></svg>`;
  const badge = root.querySelector<HTMLButtonElement>('.badge')!;
  const panel = root.querySelector<HTMLDivElement>('.panel')!;
  const toast = root.querySelector<HTMLDivElement>('.toast')!;
  const saveCard = root.querySelector<HTMLDivElement>('.save')!;
  const hintCard = root.querySelector<HTMLDivElement>('.hint')!;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  /** A short message at the bottom of the page that goes away by itself. */
  const showHint = (parts: (string | [bold: string])[], ms = 6000) => {
    hintCard.replaceChildren(...parts.map((p) => (typeof p === 'string' ? document.createTextNode(p) : el('b', '', p[0]))));
    mount();
    hintCard.style.display = 'block';
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => (hintCard.style.display = 'none'), ms);
  };
  badge.innerHTML = LOGO;
  let mounted = false;
  const mount = () => {
    if (!mounted || !host.isConnected) {
      document.documentElement.appendChild(host);
      mounted = true;
    }
  };

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) => {
    const e = document.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  /** Runs only for real user input, never for events a page script made up. */
  const onTrusted = (target: HTMLElement, fn: () => void) =>
    target.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.isTrusted) fn();
    });

  function itemRow(item: SuggestItem, onPick: () => void): HTMLButtonElement {
    const row = el('button', 'row');
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.dataset.id = item.id;
    const avatar = el('span', 'avatar', item.brand?.path ? undefined : item.brand?.letter ?? (item.title.trim()[0] || '?').toUpperCase());
    if (item.brand) {
      avatar.classList.add('brand');
      avatar.style.background = item.brand.bg;
      avatar.style.color = item.brand.ink;
      if (item.brand.path) {
        // Built from our own bundled data with DOM calls, never from page text or innerHTML.
        const NS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'currentColor');
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', item.brand.path);
        svg.append(path);
        avatar.append(svg);
      }
    }
    const text = el('span', 'text');
    const sso = item.sso ? PROVIDERS[item.sso].label : '';
    const sub = sso ? (item.username ? `${sso} · ${item.username}` : `Đăng nhập bằng ${sso}`) : item.username || (item.hasOtp ? 'Mã OTP' : '');
    text.append(el('span', 'title', item.title || '(không tên)'), el('span', 'user', sub));
    row.append(avatar, text);
    onTrusted(row, onPick);
    return row;
  }

  // ---- state ----

  let field: HTMLInputElement | HTMLTextAreaElement | null = null;
  let state: StateReply | undefined;

  const refresh = async () => {
    state = await ask<StateReply>({ type: 'state' });
    return state;
  };

  const place = () => {
    if (!field || !field.isConnected || !visible(field)) return hideField();
    const r = field.getBoundingClientRect();
    const size = Math.min(24, Math.max(16, r.height - 8));
    badge.style.width = badge.style.height = `${size}px`;
    badge.style.left = `${r.right - size - 6}px`;
    badge.style.top = `${r.top + (r.height - size) / 2}px`;
    if (panel.style.display === 'block') {
      // The browser's own saved-password list always opens below the field and is drawn above
      // the page, so ours goes above the field whenever there is room.
      const above = r.top - panel.offsetHeight - 6;
      const below = r.bottom + 6;
      const top = above >= 4 ? above : below;
      panel.dataset.side = above >= 4 ? 'above' : 'below';
      panel.style.left = `${Math.max(4, Math.min(r.left, innerWidth - panel.offsetWidth - 4))}px`;
      panel.style.top = `${top}px`;
      panel.style.minWidth = `${Math.max(260, r.width)}px`;
    }
  };

  let ticker: ReturnType<typeof setInterval> | undefined;
  function showField(input: HTMLInputElement | HTMLTextAreaElement) {
    if (state && !state.prefs.icon) return;
    // New-password boxes only get the icon for the generator; the user can turn that off per site.
    if (state && !state.prefs.generator && roleOf(input) === 'newpassword') return;
    field = input;
    mount();
    badge.style.display = 'block';
    place();
    clearInterval(ticker);
    ticker = setInterval(place, 200); // follows layout changes the page makes
  }

  function hideField() {
    field = null;
    badge.style.display = 'none';
    panel.style.display = 'none';
    clearInterval(ticker);
  }

  const here = () => location.hostname.replace(/^www\./, '').toLowerCase();
  const SUBMIT_WORDS = /log ?in|sign ?in|continue|next|submit|verify|confirm|dang nhap|tiep|xac nhan|gui/;
  const labelOf = (b: HTMLElement) => fold(`${b.textContent ?? ''} ${(b as HTMLInputElement).value ?? ''} ${b.getAttribute('aria-label') ?? ''}`);
  const pressable = (b: HTMLElement) => visible(b) && !(b as HTMLButtonElement).disabled && b.getAttribute('aria-disabled') !== 'true';

  /** Presses the button that sends the form `input` is in, the way the user would. */
  function submitFrom(input: HTMLInputElement) {
    if (!input.isConnected) return;
    const form = input.form;
    if (form) {
      const buttons = Array.from(form.querySelectorAll<HTMLElement>('button[type=submit], button:not([type]), input[type=submit]')).filter(pressable);
      const button = buttons.find((b) => SUBMIT_WORDS.test(labelOf(b))) ?? (buttons.length === 1 ? buttons[0] : undefined);
      if (button) button.click();
      else if (buttons.length === 0 && typeof form.requestSubmit === 'function') form.requestSubmit();
      else buttons[0]?.click();
      return;
    }
    // No <form>: the closest box around the field that has a button reading like "sign in".
    let box: HTMLElement | null = input.parentElement;
    for (let depth = 0; box && depth < 5; depth++, box = box.parentElement) {
      const button = Array.from(box.querySelectorAll<HTMLElement>('button, input[type=submit], input[type=button], [role=button]')).filter(pressable).find((b) => SUBMIT_WORDS.test(labelOf(b)));
      if (button) return button.click();
    }
  }

  /** After a fill: sign in for the user, unless the form still waits for something they must type. */
  function submitSoon(done: { username: boolean; password: boolean; otp: boolean }, near: HTMLInputElement | null) {
    if (!state?.prefs.autoSubmit || !(done.username || done.password || done.otp)) return;
    setTimeout(() => {
      const scope: ParentNode = near?.form ?? document;
      const inputs = Array.from(scope.querySelectorAll('input')).filter((i) => visible(i) && !i.disabled);
      // A password or code box left empty means there is nothing to send yet.
      if (inputs.some((i) => !i.value && (roleOf(i) === 'password' || (done.otp && roleOf(i) === 'otp')))) return;
      const anchor = (done.otp ? inputs.find((i) => roleOf(i) === 'otp') : undefined) ?? inputs.find((i) => roleOf(i) === 'password') ?? inputs.find((i) => roleOf(i) === 'username') ?? near;
      if (anchor) submitFrom(anchor);
    }, 350); // lets the page's own scripts notice the new values first
  }

  /** Whether the page says it sent the code somewhere (email, SMS) rather than asking for an authenticator app's. */
  const codeWasSent = () => {
    const t = fold((document.body?.innerText ?? '').slice(0, 8000)).replace(/\s+/g, ' ');
    return /(sent|send|emailed|texted|gui|vua gui|da gui).{0,80}(e-?mail|inbox|hop thu|sms|text message|tin nhan|so dien thoai|phone)/.test(t) || /(check|kiem tra).{0,30}(e-?mail|inbox|hop thu|tin nhan)/.test(t);
  };

  /** null until asked: whether a sign-in the user started is being carried through this tab. */
  let flowOn: boolean | null = null;
  const stepDone = { password: false, otp: false };

  async function fill(id: string) {
    const target = field;
    const reply = await ask<FillReply>({ type: 'fill', id });
    if (!reply?.ok) return;
    target?.focus();
    const done = fillPage({
      host: here(),
      username: reply.username ?? '',
      password: reply.password ?? '',
      otp: reply.otp ?? '',
      scopeToFocused: !!target,
    });
    panel.style.display = 'none';
    toast.style.display = 'none';
    // The code has nowhere to go on this step (it is asked on the next one, or the box was not
    // recognised): put it on the clipboard so it can be pasted.
    if (reply.otp && !done.otp) void copyCode(reply.otp);
    if (state?.prefs.autoSubmit) {
      flowOn = true;
      stepDone.password ||= done.password;
      stepDone.otp ||= done.otp;
      void ask({ type: 'flowStep', ...done });
      submitSoon(done, target instanceof HTMLInputElement ? target : null);
    }
  }

  const ring = root.querySelector<HTMLDivElement>('.ring')!;
  let ringTimer: ReturnType<typeof setInterval> | undefined;
  /** Draws a ring around a button of the page for a few seconds (without touching the page). */
  function pointAt(target: HTMLElement) {
    target.scrollIntoView({ block: 'center', inline: 'nearest' });
    mount();
    const started = Date.now();
    const draw = () => {
      const r = target.getBoundingClientRect();
      if (!target.isConnected || Date.now() - started > 6000) {
        ring.style.display = 'none';
        clearInterval(ringTimer);
        return;
      }
      Object.assign(ring.style, { display: 'block', left: `${r.left - 6}px`, top: `${r.top - 6}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
    };
    clearInterval(ringTimer);
    draw();
    ringTimer = setInterval(draw, 100);
  }

  /**
   * A "Sign in with Google" login picked from the list: press the site's Google button for the user
   * (`press`: only when this is a real click on the page, which a popup needs), and say which account.
   */
  function useSso(item: SuggestItem, press = true) {
    if (!item.sso) return;
    panel.style.display = 'none';
    toast.style.display = 'none';
    if (press) void ask({ type: 'ssoUsed', id: item.id });
    const label = PROVIDERS[item.sso].label;
    const account: (string | [string])[] = item.username ? [' · chọn tài khoản ', [item.username]] : [];
    const found = isTop ? ssoButtons().find((b) => b.provider === item.sso) : undefined;
    if (!found) {
      showHint([`${item.title || 'Trang này'} đăng nhập bằng ${label}`, ...account, `. Bấm nút ${label} của trang.`], 10000);
      return;
    }
    pointAt(found.el);
    if (found.frame || !press) {
      showHint([`Bấm nút ${label} được đánh dấu`, ...account], 10000);
      return;
    }
    found.el.click();
    showHint([`Đang đăng nhập bằng ${label}`, ...account], 8000);
  }

  async function copyCode(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      showHint(['Đã chép mã OTP ', [code.replace(/^(\d{3})(\d{3})$/, '$1 $2')], ' · dán vào ô mã ở bước sau']);
    } catch {
      showHint(['Mã OTP: ', [code], ' (không chép được, gõ tay)'], 15000);
    }
  }

  /**
   * "Fill anyway", for boxes KaiPass did not recognise: the username into a text box (then the
   * password into the next password box), the password into a password box.
   */
  async function fillManual(id: string, target: HTMLInputElement) {
    const reply = await ask<FillReply>({ type: 'fill', id });
    panel.style.display = 'none';
    if (!reply?.ok) return;
    const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('input')).filter((i) => visible(i) && !i.disabled && !i.readOnly);
    if (kind(target) === 'password') {
      put(target, reply.password ?? '');
    } else {
      put(target, reply.username ?? '');
      const pw = boxes.find((i) => kind(i) === 'password' && !!(target.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_FOLLOWING));
      if (pw && reply.password) put(pw, reply.password);
    }
    if (reply.otp) void copyCode(reply.otp);
    target.focus();
  }

  /** Puts a card or address into the form `target` is in. */
  async function fillForm(choice: FormChoice, target: HTMLElement) {
    const reply = await ask<{ ok: boolean; kind?: 'card' | 'address'; values?: FormValues }>({ type: 'form', id: choice.id });
    panel.style.display = 'none';
    if (!reply?.ok || !reply.values) {
      showHint(['KaiPass chỉ điền thẻ và địa chỉ vào trang HTTPS.']);
      return;
    }
    const v = reply.values;
    const scope: ParentNode = (target as HTMLInputElement).form ?? document;
    const exp = v.exp ? splitExpiry(v.exp) : undefined;
    const setSelect = (sel: HTMLSelectElement, wanted: string[]) => {
      const opt = Array.from(sel.options).find((o) => wanted.some((w) => o.value === w || o.text.trim() === w));
      if (!opt) return;
      sel.value = opt.value;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    };
    for (const box of Array.from(scope.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea'))) {
      if (box.disabled || (box as HTMLInputElement).readOnly || !visible(box)) continue;
      if (reply.kind === 'card') {
        if (box instanceof HTMLTextAreaElement) continue;
        const part = cardPart(box);
        if (!part) continue;
        if (box instanceof HTMLSelectElement) {
          if (part === 'month' && exp) setSelect(box, [exp.month, String(Number(exp.month))]);
          if (part === 'year' && exp) setSelect(box, [exp.year, exp.year.slice(2)]);
          continue;
        }
        const value =
          part === 'number' ? digitsOf(v.number ?? '')
          : part === 'name' ? v.name
          : part === 'csc' ? v.csc
          : part === 'month' ? exp?.month
          : part === 'year' ? (box.maxLength === 2 ? exp?.year.slice(2) : exp?.year)
          : exp ? `${exp.month}/${box.maxLength >= 7 ? exp.year : exp.year.slice(2)}` : v.exp;
        if (value) put(box, value);
      } else {
        const part = addressPart(box);
        const value = part ? v[part] : undefined;
        if (!value) continue;
        if (box instanceof HTMLSelectElement) {
          // Country and province lists: the option whose words are the saved ones.
          const want = fold(value).replace(/[^a-z0-9]/g, '');
          const opt = Array.from(box.options).find((o) => fold(o.text).replace(/[^a-z0-9]/g, '') === want || fold(o.value).replace(/[^a-z0-9]/g, '') === want);
          if (opt) setSelect(box, [opt.value]);
          continue;
        }
        if (box.value) continue;
        put(box as HTMLInputElement, value);
      }
    }
  }

  /**
   * The user picked a login a moment ago (here or on the page before) and the sign-in now shows
   * its next step: fill the password, or the code, and carry on. Each step happens once.
   */
  let continuing = false;
  async function maybeContinue(): Promise<boolean> {
    if (continuing || flowOn === false) return false;
    const empty = (role: FieldRole) => Array.from(document.querySelectorAll('input')).find((i) => roleOf(i) === role && !i.value) ?? null;
    // A code the site sent by email or SMS is not the authenticator's: leave that box to the user.
    const otpBox = stepDone.otp || codeWasSent() ? null : empty('otp');
    const pwBox = stepDone.password ? null : empty('password');
    const want = otpBox ? 'otp' : pwBox ? 'password' : null;
    if (!want) return false;
    continuing = true;
    try {
      if (flowOn === null) flowOn = !!(await refresh())?.flow;
      if (!flowOn) return false;
      stepDone[want] = true;
      const reply = await ask<FillReply>({ type: 'flow', want });
      if (!reply?.ok) return false;
      if (!state) await refresh();
      const done = fillPage({
        host: here(),
        username: want === 'password' ? (reply.username ?? '') : '',
        password: want === 'password' ? (reply.password ?? '') : '',
        otp: reply.otp ?? '',
      });
      stepDone.otp ||= done.otp;
      toastShown = true;
      toast.style.display = 'none';
      submitSoon(done, want === 'otp' ? otpBox : pwBox);
      return done.password || done.otp;
    } finally {
      continuing = false;
    }
  }

  const put = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    // Frameworks such as React watch the native setter, not plain assignment.
    const setter = Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  /** Puts a generated password in the new-password box and its confirmation, then offers to save it. */
  function useGenerated(value: string) {
    const target = field;
    if (!(target instanceof HTMLInputElement)) return;
    const boxes = newPasswordFields(target);
    for (const b of boxes.length ? boxes : [target]) put(b, value);
    panel.style.display = 'none';
    // Ask to save straight away, so the password cannot be lost if the page moves on. Submitting
    // the form later asks again only if it was not saved (or the username was typed afterwards).
    const username = usernameNear(target, target.form ?? document);
    void ask<SavePromptReply>({ type: 'captured', username, password: value }).then((reply) => {
      if (reply?.prompt) showSaveCard(reply);
    });
  }

  /** A row for a card or an address in the in-page list. */
  function formRow(choice: FormChoice, onPick: () => void): HTMLButtonElement {
    const row = el('button', 'row');
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.dataset.id = choice.id;
    const text = el('span', 'text');
    text.append(el('span', 'title', choice.title), el('span', 'user', choice.sub));
    row.append(el('span', 'avatar', choice.kind === 'card' ? '💳' : '🏠'), text);
    onTrusted(row, onPick);
    return row;
  }

  /** `manual`: asked for with the shortcut or the right-click menu, on a box KaiPass may not have recognised. */
  async function openPanel(manual = false) {
    if (!field) return;
    const s = await refresh();
    if (!s || !field) return;
    const target = field;
    panel.replaceChildren();
    const head = el('div', 'head');
    const logo = el('span', 'logo');
    logo.innerHTML = LOGO;
    head.append(logo, el('span', 'grow', 'KaiPass'));
    panel.append(head);
    const role = roleOf(target);
    const formKind = role ? null : formKindOf(target);
    const items = role === 'otp' ? s.items.filter((i) => i.hasOtp) : s.items;
    const aliasHere = !!s.alias && target instanceof HTMLInputElement && signupEmailBox(target);
    if (aliasHere) {
      // An address only this site gets; mail still arrives in the user's own inbox.
      panel.append(el('div', 'section', 'Email riêng cho trang này'));
      const row = el('button', 'row');
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.dataset.alias = s.alias;
      const text = el('span', 'text');
      text.append(el('span', 'alias', s.alias), el('span', 'user', 'Thư vẫn về hộp thư của bạn; lộ ra là biết trang nào làm lộ'));
      row.append(el('span', 'avatar', '@'), text);
      onTrusted(row, () => {
        put(target, s.alias);
        panel.style.display = 'none';
      });
      panel.append(row);
      if (items.length > 0 && !s.locked) panel.append(el('div', 'section', 'Tài khoản đã lưu'));
    }
    if (role === 'newpassword' && !s.locked && s.prefs.generator) {
      // A box for a new password: offer a strong one instead of the saved logins.
      let value = generatePassword(defaultGen);
      const box = el('div', 'gen');
      const shown = el('span', 'pw', value);
      const again = el('button', 'again', '↻');
      again.setAttribute('aria-label', 'Tạo mật khẩu khác');
      again.title = 'Tạo mật khẩu khác';
      onTrusted(again, () => {
        value = generatePassword(defaultGen);
        shown.textContent = value;
      });
      box.append(shown, again);
      const use = el('button', 'wide', 'Dùng mật khẩu mạnh này');
      onTrusted(use, () => useGenerated(value));
      panel.append(el('div', 'note', 'KaiPass tạo mật khẩu mới cho bạn:'), box, use);
    } else if (s.locked) {
      panel.append(el('div', 'note', 'KaiPass đang khoá.'));
      const b = el('button', 'action', 'Mở khoá');
      onTrusted(b, () => void ask({ type: 'open' }));
      panel.append(b);
    } else if (formKind) {
      const choices = s.forms.filter((f) => f.kind === formKind);
      if (choices.length === 0) {
        panel.append(el('div', 'note', formKind === 'card' ? 'Chưa có thẻ nào trong KaiPass. Thêm mục "Thẻ" có số thẻ để điền nhanh.' : 'Chưa có địa chỉ nào trong KaiPass. Thêm mục "Giấy tờ" có trường "Địa chỉ".'));
        const b = el('button', 'action', 'Mở KaiPass');
        onTrusted(b, () => void ask({ type: 'open' }));
        panel.append(b);
      } else {
        for (const c of choices) panel.append(formRow(c, () => void fillForm(c, target)));
      }
    } else if (aliasHere && !role && !manual) {
      // Only the address on offer: nothing to sign in with on a sign-up email box.
    } else if (role === 'otp' && items.length === 0 && s.items.length > 0) {
      // Unlocked, and there is a login for this site: it just has no authenticator secret saved.
      panel.append(el('div', 'note', `Tài khoản đã lưu cho ${s.host || 'trang này'} chưa có mã OTP trong KaiPass. Mã gửi qua SMS hoặc email thì nhập tay; mã từ ứng dụng xác thực thì thêm "Mã bí mật OTP" vào tài khoản đó.`));
      const b = el('button', 'action', 'Mở KaiPass');
      onTrusted(b, () => void ask({ type: 'open' }));
      panel.append(b);
    } else if (items.length === 0) {
      panel.append(el('div', 'note', `Chưa có đăng nhập nào lưu cho ${s.host || 'trang này'}.`));
      const b = el('button', 'action', 'Mở KaiPass');
      onTrusted(b, () => void ask({ type: 'open' }));
      panel.append(b);
    } else {
      // A box KaiPass recognises gets the usual fill; any other box gets exactly what was asked for.
      for (const item of items) {
        panel.append(itemRow(item, () => void (item.sso ? useSso(item) : role || !(target instanceof HTMLInputElement) ? fill(item.id) : fillManual(item.id, target))));
      }
    }
    mount();
    panel.style.display = 'block';
    place();
  }

  // ---- suggestion card (top frame only) ----

  let toastShown = false;
  async function maybeToast() {
    if (!isTop || toastShown) return;
    // A page with only "Sign in with Google" buttons is a login page too, for logins kept that way.
    const fields = hasLoginFields();
    if (!fields && !ssoButtons().length) return;
    // A sign-up or change-password page is not the place to suggest signing in.
    const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type=password]')).filter(visible);
    if (boxes.length && boxes.every((b) => roleOf(b) === 'newpassword')) return;
    const s = await refresh();
    if (!s || s.locked || !s.prefs.toast || toastShown) return;
    const items = fields ? s.items : s.items.filter((i) => i.sso);
    if (items.length === 0) return;
    toastShown = true;
    toast.replaceChildren();
    const head = el('div', 'head');
    const logo = el('span', 'logo');
    logo.innerHTML = LOGO;
    const title = el('span', 'grow');
    title.append(el('div', '', 'Đăng nhập bằng KaiPass'), el('div', 'sub', s.host));
    const close = el('button', 'x', '×');
    close.setAttribute('aria-label', 'Đóng');
    onTrusted(close, () => (toast.style.display = 'none'));
    head.append(logo, title, close);
    toast.append(head);
    const list = el('div', 'list');
    const addRow = (item: SuggestItem) =>
      list.append(
        itemRow(item, () => {
          if (item.sso) return useSso(item);
          const first = passwordFields()[0] ?? Array.from(document.querySelectorAll('input')).find((i) => roleOf(i));
          field = first ?? null;
          void fill(item.id);
        }),
      );
    const SHOWN = 4;
    items.slice(0, SHOWN).forEach(addRow);
    toast.append(list);
    if (items.length > SHOWN) {
      const more = el('button', 'more', `Xem thêm ${items.length - SHOWN} tài khoản`);
      onTrusted(more, () => {
        items.slice(SHOWN).forEach(addRow);
        more.remove();
      });
      toast.append(more);
    }
    mount();
    toast.style.display = 'block';
    // Top centre is where the eye is, but never on top of the page's own boxes and buttons:
    // then the card moves to the corner.
    toast.classList.remove('corner');
    const card = toast.getBoundingClientRect();
    const covers = Array.from(document.querySelectorAll<HTMLElement>('input, button, select, textarea, [role=button]')).some((n) => {
      if (!visible(n)) return false;
      const r = n.getBoundingClientRect();
      return r.left < card.right && r.right > card.left && r.top < card.bottom && r.bottom > card.top;
    });
    toast.classList.toggle('corner', covers);
  }

  // ---- offering to save what the user typed ----

  function showSaveCard(reply: SavePromptReply) {
    if (!isTop || !reply.prompt) return;
    toastShown = true;
    toast.style.display = 'none';
    saveCard.replaceChildren();
    const head = el('div', 'head');
    const logo = el('span', 'logo');
    logo.innerHTML = LOGO;
    const title = el('span', 'grow');
    const sso = reply.provider ? PROVIDERS[reply.provider].label : '';
    const isCard = !!reply.card;
    const onlyAddress = !isCard && !!reply.address;
    const heading = isCard
      ? reply.prompt === 'update' ? 'Cập nhật hạn thẻ trong KaiPass?' : 'Lưu thẻ vào KaiPass?'
      : onlyAddress ? 'Lưu địa chỉ vào KaiPass?'
      : sso ? `Ghi nhớ: trang này đăng nhập bằng ${sso}?` : reply.prompt === 'update' ? 'Cập nhật mật khẩu trong KaiPass?' : 'Lưu đăng nhập vào KaiPass?';
    title.append(
      el('div', '', heading),
      el('div', 'sub', reply.host ?? ''),
    );
    const close = el('button', 'x', '×');
    close.setAttribute('aria-label', 'Đóng');
    head.append(logo, title, close);
    // The username can be typed or corrected here: pages often hide it on another step, or the
    // box KaiPass picked was not the account name.
    const who = el('label', 'who');
    const name = el('input', 'who-name');
    name.type = 'text';
    name.value = reply.username ?? '';
    name.placeholder = isCard ? 'Tên thẻ' : onlyAddress ? 'Tên địa chỉ' : sso ? 'Email của tài khoản (không bắt buộc)' : 'Tên đăng nhập hoặc email';
    name.autocomplete = 'off';
    name.spellcheck = false;
    name.setAttribute('aria-label', isCard ? 'Tên thẻ' : onlyAddress ? 'Tên địa chỉ' : sso ? `Tài khoản ${sso}` : 'Tên đăng nhập');
    // Keystrokes stay with KaiPass: the page's own shortcuts must not react to them.
    for (const type of ['keydown', 'keyup', 'keypress', 'input', 'paste']) name.addEventListener(type, (e) => e.stopPropagation());
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.isTrusted) {
        e.preventDefault();
        answer('save');
      }
    });
    // A "Sign in with Google" login has no password to show.
    // With a card, its billing address is saved too unless unticked.
    const withAddress = el('input', 'with-address');
    withAddress.type = 'checkbox';
    withAddress.checked = true;
    if (isCard) {
      who.append(el('div', 'who-label', 'Tên thẻ'), name, el('div', 'user', reply.card!));
      if (reply.address) {
        const line = el('label', 'also');
        line.append(withAddress, el('span', '', `Lưu cả địa chỉ: ${reply.address}`));
        who.append(line);
      }
    } else if (onlyAddress) who.append(el('div', 'who-label', 'Tên địa chỉ'), name, el('div', 'user', reply.address!));
    else if (sso) who.append(el('div', 'who-label', `Tài khoản ${sso}`), name);
    else who.append(el('div', 'who-label', 'Tên đăng nhập'), name, el('div', 'user', '••••••••••'));
    const buttons = el('div', 'buttons');
    const save = el('button', 'action', reply.prompt === 'update' ? 'Cập nhật' : 'Lưu');
    const later = el('button', 'ghost', 'Để sau');
    const never = el('button', 'link', 'Không bao giờ cho trang này');
    buttons.append(save, later, never);
    saveCard.append(head, who, buttons);
    const answer = (action: 'save' | 'dismiss' | 'never') => {
      saveCard.style.display = 'none';
      void ask({ type: 'saveAnswer', action, ...(action === 'save' ? { username: name.value.trim(), ...(isCard && reply.address ? { withAddress: withAddress.checked } : {}) } : {}) });
    };
    onTrusted(save, () => answer('save'));
    onTrusted(later, () => answer('dismiss'));
    onTrusted(close, () => answer('dismiss'));
    onTrusted(never, () => answer('never'));
    mount();
    saveCard.style.display = 'block';
    // Nothing was found to call the account: ask for it straight away.
    if (!name.value && !sso && !isCard && !onlyAddress) name.focus({ preventScroll: true });
  }

  const usernameNear = (pw: HTMLInputElement | null, scope: ParentNode): string => {
    const fields = Array.from(scope.querySelectorAll('input')).filter((i) => roleOf(i) === 'username' && i.value);
    if (!pw) return fields[0]?.value ?? '';
    const before = fields.filter((i) => !!(i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING));
    return (before.pop() ?? fields[0])?.value ?? '';
  };

  /** Picks the password being set (sign-up, change) or used (sign-in) in a form. */
  function choosePassword(scope: ParentNode): HTMLInputElement | null {
    const all = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type=password]')).filter(
      (i) => i.value && !codeBox(i),
    );
    if (!all.length) return null;
    const fresh = all.filter((i) => i.autocomplete === 'new-password');
    if (fresh.length) return fresh[0];
    if (all.length === 3) return all[1]; // current, new, confirm
    if (all.length === 2 && all[0].value !== all[1].value) return all[1]; // current, new
    return all[0];
  }

  /** A card or an address typed into the form being sent: offered for saving like a login. */
  let lastForm = '';
  const boxValue = (b: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) =>
    (b instanceof HTMLSelectElement ? (b.value ? b.selectedOptions[0]?.text || b.value : '') : b.value).replace(/\s+/g, ' ').trim();
  function captureForm(scope: ParentNode) {
    const read = (where: ParentNode) => {
      const card: Partial<CardToSave> = {};
      const address: AddressToSave = {};
      let month = '';
      let year = '';
      for (const b of Array.from(where.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea'))) {
        if (b.disabled || !visible(b) || (b instanceof HTMLInputElement && kind(b) === 'password' && !cardPart(b))) continue;
        const value = boxValue(b);
        if (!value) continue;
        const part = b instanceof HTMLTextAreaElement ? null : cardPart(b);
        if (part) {
          const raw = b instanceof HTMLSelectElement ? b.value || value : value;
          if (part === 'number') card.number ??= digitsOf(raw);
          else if (part === 'name') card.name ??= raw;
          else if (part === 'csc') card.csc ??= raw;
          else if (part === 'month') month ||= raw.match(/\d+/)?.[0] ?? '';
          else if (part === 'year') year ||= raw.match(/\d+/)?.[0] ?? '';
          else card.exp ??= raw;
          continue;
        }
        const a = addressPart(b);
        if (a && roleOf(b) !== 'username') address[a] ??= value;
      }
      if (!card.exp && month && year) card.exp = `${month}/${year}`;
      card.exp = normalExpiry(card.exp) || undefined;
      if (card.number && !luhnOk(card.number)) delete card.number;
      return { card, address };
    };
    let found = read(scope);
    if (!found.card.number && !found.address.street && scope !== document) found = read(document);
    const { card, address } = found;
    // The card's boxes may be in a payment provider's frames, which told the background already.
    const framed = !card.number && !!document.querySelector('iframe');
    if (!card.number && !address.street && !framed) return;
    const key = JSON.stringify([card, address]);
    if (key === lastForm) return;
    lastForm = key;
    void ask<SavePromptReply>({ type: 'capturedForm', card, ...(address.street ? { address } : {}) }).then((reply) => {
      if (reply?.prompt) setTimeout(() => document.visibilityState === 'visible' && showSaveCard(reply), 900);
    });
  }

  // In a payment provider's frame (Stripe and the like): each card box is told to the background
  // as the user leaves it, since the page's own form is sent from outside the frame.
  if (!isTop) {
    const report = (e: Event) => {
      const b = e.composedPath()[0];
      if (!e.isTrusted || !(b instanceof HTMLInputElement || b instanceof HTMLSelectElement)) return;
      const part = cardPart(b);
      const value = (b.value ?? '').trim();
      if (!part || !value || (part === 'number' && !luhnOk(digitsOf(value)))) return;
      void ask({ type: 'cardPart', part, value });
    };
    document.addEventListener('change', report, true);
    document.addEventListener('focusout', report, true);
  }

  let lastCapture = '';
  function capture(from: EventTarget | null) {
    const node = from instanceof Element ? from : null;
    const scope: ParentNode = (node?.closest('form') as HTMLFormElement | null) ?? document;
    captureForm(scope);
    const pw = choosePassword(scope) ?? (scope === document ? null : choosePassword(document));
    const username = usernameNear(pw, pw?.form ?? scope);
    if (!pw) {
      if (username) void ask({ type: 'sawUsername', username });
      return;
    }
    const key = `${username}\u0000${pw.value}`;
    if (key === lastCapture) return;
    lastCapture = key;
    void ask<SavePromptReply>({ type: 'captured', username, password: pw.value }).then((reply) => {
      // If the page stays (single-page apps), ask here; if it navigates, the next page asks.
      if (reply?.prompt) setTimeout(() => document.visibilityState === 'visible' && showSaveCard(reply), 900);
    });
  }

  document.addEventListener('submit', (e) => e.isTrusted && capture(e.target), true);
  document.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted) return;
      const target = e.composedPath()[0];
      if (!(target instanceof Element) || e.composedPath().includes(host)) return;
      const button = target.closest<HTMLElement>('button, input[type=submit], input[type=button], [role=button]');
      if (!button) return;
      // Only buttons that look like they send the form, not "show password" toggles and the like.
      const label = `${button.textContent ?? ''} ${(button as HTMLInputElement).value ?? ''} ${button.getAttribute('aria-label') ?? ''}`;
      const submits =
        (button instanceof HTMLButtonElement && button.type === 'submit' && !!button.form) ||
        (button instanceof HTMLInputElement && button.type === 'submit') ||
        /log ?in|sign ?in|sign ?up|register|continue|next|submit|create|save|done|update|pay|place order|checkout|đăng nhập|đăng ký|tiếp|lưu|xác nhận|thanh toán|đặt hàng|cập nhật|xong/i.test(label);
      if (submits) capture(button);
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.isTrusted && e.key === 'Enter' && e.composedPath()[0] instanceof HTMLInputElement && !e.composedPath().includes(host)) capture(e.composedPath()[0]);
    },
    true,
  );

  // ---- noticing "Sign in with Google / Facebook…" ----

  const NOT_A_CHOICE = /close|đóng|cancel|huỷ|hủy|dismiss/i;
  document.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted) return;
      const path = e.composedPath();
      const target = path[0];
      if (!(target instanceof Element) || path.includes(host)) return;
      const own = providerOfHost(location.hostname);
      if (own) {
        // The provider's own page or frame: its account chooser, or its button placed on a site.
        const account = accountNear(target);
        const control = target.closest<HTMLElement>('button, a, [role=button], [role=link], [tabindex]');
        const closing = control && NOT_A_CHOICE.test(`${control.getAttribute('aria-label') ?? ''} ${control.textContent ?? ''}`);
        if (account || (!isTop && control && !closing)) void ask({ type: 'sso', provider: own, ...(account ? { account } : {}) });
        return;
      }
      const b = target.closest<HTMLElement>(SSO_SELECTOR);
      const provider = b ? ssoOf(b) : undefined;
      if (provider) void ask({ type: 'sso', provider });
    },
    true,
  );

  /**
   * After a click on "Sign in with Google": the sign-in may go on in a popup or in Google's frame
   * while this page stays. Ask about saving once the user is back here.
   */
  let ssoWaitUntil = 0;
  const askSsoSave = () => {
    if (!ssoWaitUntil || Date.now() > ssoWaitUntil || document.visibilityState !== 'visible') return;
    void ask<SavePromptReply>({ type: 'pendingSave' }).then((reply) => {
      if (!reply?.prompt || !ssoWaitUntil) return;
      ssoWaitUntil = 0;
      showSaveCard(reply);
    });
  };
  function waitForSso() {
    ssoWaitUntil = Date.now() + 10 * 60_000;
    // Signed in right here (Google's one-tap frame): no popup to come back from.
    setTimeout(() => document.hasFocus() && askSsoSave(), __KAIPASS_TEST__ ? 1500 : 5000);
  }
  if (isTop) {
    addEventListener('focus', () => setTimeout(askSsoSave, 300));
    document.addEventListener('visibilitychange', askSsoSave);
  }

  // ---- events ----

  document.addEventListener(
    'focusin',
    (e) => {
      const target = e.composedPath()[0];
      if (target === host || e.composedPath().includes(host)) return;
      const role = roleOf(target);
      const other = !role && (formKindOf(target) || signupEmailBox(target));
      if (role || other) {
        if (field !== target) panel.style.display = 'none';
        void refresh().then(() => {
          // An email box on a sign-up form only has something to offer when aliases are on.
          if (role || formKindOf(target) || state?.alias) showField(target as HTMLInputElement);
        });
      }
    },
    true,
  );

  document.addEventListener(
    'focusout',
    () => {
      setTimeout(() => {
        const active = document.activeElement;
        if (active !== host && active !== field) hideField();
      }, 150);
    },
    true,
  );

  // Clicking into a login field opens the list, like a browser's own suggestions.
  document.addEventListener(
    'mousedown',
    (e) => {
      if (!e.isTrusted || e.composedPath()[0] === host || e.composedPath().includes(host)) return;
      const target = e.composedPath()[0];
      const formKind = roleOf(target) ? null : formKindOf(target);
      if (roleOf(target)) {
        void refresh().then(() => {
          showField(target as HTMLInputElement);
          const wantsNew = roleOf(target) === 'newpassword' && !(target as HTMLInputElement).value && !!state?.prefs.generator;
          const alias = !!state?.alias && signupEmailBox(target) && !(target as HTMLInputElement).value;
          if (state && !state.locked && (state.items.length > 0 || wantsNew || alias)) void openPanel();
        });
      } else if (formKind) {
        void refresh().then(() => {
          showField(target as HTMLInputElement);
          if (state && !state.locked && state.forms.some((f) => f.kind === formKind)) void openPanel();
        });
      } else if (signupEmailBox(target)) {
        void refresh().then(() => {
          if (!state?.alias) return;
          showField(target as HTMLInputElement);
          if (!(target as HTMLInputElement).value) void openPanel();
        });
      } else if (!e.composedPath().includes(host)) {
        panel.style.display = 'none';
      }
    },
    true,
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (!e.isTrusted) return;
      if (e.key === 'Escape') panel.style.display = 'none';
      if (e.key === 'ArrowDown' && field && e.composedPath()[0] === field && panel.style.display !== 'block') {
        e.preventDefault();
        void openPanel();
      }
    },
    true,
  );

  onTrusted(badge, () => {
    if (panel.style.display === 'block') panel.style.display = 'none';
    else void openPanel();
  });
  // Keep the field focused while the user presses our button.
  badge.addEventListener('mousedown', (e) => e.preventDefault());
  panel.addEventListener('mousedown', (e) => e.preventDefault());

  addEventListener('scroll', place, { capture: true, passive: true });
  addEventListener('resize', place, { passive: true });

  /** Carry on a sign-in already under way; otherwise offer the saved logins. */
  const onPageChange = async () => {
    if (!(await maybeContinue())) await maybeToast();
  };

  // ---- passkeys: the page's WebAuthn requests, passed on by src/ext/page.ts ----

  const PK_TAG = 'kaipass-pk';
  const pkCard = root.querySelector<HTMLDivElement>('.pk')!;
  // The frame's real origin: a sandboxed frame's is "null" even though its address names a site
  // (ChatGPT's cdn.platform.openai.com frames), and a message aimed at that address is refused.
  const pageOrigin = self.origin;
  const toPage = (id: number, reply: unknown) => {
    if (pageOrigin !== 'null') window.postMessage({ tag: PK_TAG, dir: 'in', id, reply }, pageOrigin);
  };
  /** A page inside another site's frame does not get passkeys from KaiPass. */
  const ownTop = () => {
    try {
      return pageOrigin !== 'null' && window.top!.location.origin === pageOrigin;
    } catch {
      return false;
    }
  };
  /** The request the card on screen belongs to, and how to take it down. */
  let pkOpen: { id: number; end: (reply: unknown | null) => void } | null = null;
  /** Set while a card says "KaiPass is locked": what to do again once it is unlocked. */
  let pkRetry: (() => void) | null = null;

  function pkShow(id: number, conditional: boolean, title: string, sub: string, body: Node[], buttons: [label: string, kind: 'action' | 'ghost', run: () => void][]) {
    pkOpen?.end(null);
    const end = (reply: unknown | null) => {
      if (pkOpen?.id === id) pkOpen = null;
      pkRetry = null;
      pkCard.style.display = 'none';
      if (reply) toPage(id, reply);
    };
    pkOpen = { id, end };
    const head = el('div', 'head');
    const logo = el('span', 'logo');
    logo.innerHTML = LOGO;
    const text = el('span', 'grow');
    text.append(el('div', '', title), el('div', 'sub', sub));
    const close = el('button', 'x', '×');
    close.setAttribute('aria-label', 'Đóng');
    // Closing a sign-in the site is waiting on refuses it; a quiet suggestion is put away and the
    // browser's own passkey autofill carries on.
    onTrusted(close, () => end(conditional ? { action: 'native' } : { action: 'abort' }));
    head.append(logo, text, close);
    const row = el('div', 'buttons');
    for (const [label, kind, run] of buttons) {
      const b = el('button', kind, label);
      onTrusted(b, run);
      row.append(b);
    }
    pkCard.replaceChildren(head, ...body, ...(buttons.length ? [row] : []));
    toast.style.display = 'none';
    toastShown = true;
    mount();
    pkCard.style.display = 'block';
    return end;
  }

  /** "KaiPass is locked", with a way to unlock (the request is taken up again afterwards) and a way round. */
  function pkLocked(id: number, conditional: boolean, why: string, again: () => void) {
    const end = pkShow(id, conditional, 'Passkey trong KaiPass', here(), [el('div', 'note', why)], [
      ['Mở khoá', 'action', () => void ask({ type: 'open' })],
      ...(conditional ? [] : ([['Dùng thiết bị khác', 'ghost', () => end({ action: 'native' })]] as [string, 'ghost', () => void][])),
    ]);
    pkRetry = again;
  }

  async function pkCreate(id: number, p: { rpId: string; rpName: string; user: { id: string; name: string; displayName: string }; challenge: string; algs: number[]; exclude: string[]; attachment: string }) {
    // KaiPass makes ES256 passkeys; a site that asks for a plug-in security key wants something else.
    if ((p.algs.length && !p.algs.includes(-7)) || p.attachment === 'cross-platform') return toPage(id, { action: 'native' });
    if ((await refresh())?.locked) return pkLocked(id, false, 'KaiPass đang khoá. Mở khoá để lưu passkey của trang này vào KaiPass.', () => void pkCreate(id, p));
    // The site lists the passkeys this user already has; one of them being in KaiPass means there
    // is nothing new to make.
    if (p.exclude.length) {
      const have = await ask<PkListReply>({ type: 'pkList', rpId: p.rpId, allow: p.exclude });
      if (have && !have.bad && have.items.length > 0) return toPage(id, { action: 'exists' });
    }
    const who = el('div', 'who');
    who.append(el('div', 'title', p.user.name || p.user.displayName || '(không có tên)'), el('div', 'user', p.rpName || p.rpId || here()));
    const end = pkShow(id, false, 'Lưu passkey vào KaiPass?', p.rpId || here(), [who], [
      [
        'Lưu passkey',
        'action',
        () => {
          pkCard.style.display = 'none';
          void ask<PkReply>({ type: 'pkCreate', rpId: p.rpId, rpName: p.rpName, user: p.user, challenge: p.challenge, exclude: p.exclude }).then((r) => {
            if (r?.ok && r.result) end({ action: 'done', result: r.result });
            else if (r?.error === 'exists') end({ action: 'exists' });
            else if (r?.error === 'locked') pkLocked(id, false, 'KaiPass đang khoá. Mở khoá để lưu passkey của trang này vào KaiPass.', () => void pkCreate(id, p));
            else end({ action: 'native' });
          });
        },
      ],
      ['Dùng thiết bị khác', 'ghost', () => end({ action: 'native' })],
    ]);
  }

  async function pkGet(id: number, p: { rpId: string; challenge: string; allow: string[]; conditional: boolean }) {
    const list = await ask<PkListReply>({ type: 'pkList', rpId: p.rpId, allow: p.allow });
    if (!list || list.bad) return toPage(id, { action: 'native' });
    if (list.locked) {
      // Locked, and no passkey known for this site: nothing to offer, the browser carries on.
      if (!list.has) return toPage(id, { action: 'native' });
      return pkLocked(id, p.conditional, 'KaiPass có passkey cho trang này nhưng đang khoá.', () => void pkGet(id, p));
    }
    if (list.items.length === 0) return toPage(id, { action: 'native' });
    const rows = list.items.map((item: PasskeyChoice) => {
      const row = el('button', 'row');
      row.type = 'button';
      const text = el('span', 'text');
      text.append(el('span', 'title', item.username || item.title || '(không tên)'), el('span', 'user', `Passkey · ${item.title}`));
      row.append(el('span', 'avatar', '🔑'), text);
      onTrusted(row, () => {
        pkCard.style.display = 'none';
        void ask<PkReply>({ type: 'pkSign', id: item.id, rpId: p.rpId, challenge: p.challenge }).then((r) => {
          if (r?.ok && r.result) end({ action: 'done', result: r.result });
          else if (r?.error === 'locked') pkLocked(id, p.conditional, 'KaiPass đang khoá.', () => void pkGet(id, p));
          else end({ action: 'native' });
        });
      });
      return row;
    });
    const list_ = el('div', 'list');
    list_.append(...rows);
    const end = pkShow(id, p.conditional, 'Đăng nhập bằng passkey', p.rpId || here(), [list_], p.conditional ? [] : [['Dùng thiết bị khác', 'ghost', () => end({ action: 'native' })]]);
  }

  window.addEventListener('message', (e) => {
    const d = e.data as { tag?: string; dir?: string; id?: number; type?: string; payload?: unknown } | null;
    if (e.source !== window || !d || d.tag !== PK_TAG || d.dir !== 'out' || typeof d.id !== 'number') return;
    const { id, type } = d;
    // Whatever the page sent is only ever read as short strings and lists of them.
    const raw = (d.payload && typeof d.payload === 'object' ? d.payload : {}) as Record<string, unknown>;
    const str = (v: unknown, max = 1024) => (typeof v === 'string' ? v.slice(0, max) : '');
    const list = (v: unknown) => (Array.isArray(v) ? v.slice(0, 64).map((x) => str(x)) : []);
    const user = (raw.user && typeof raw.user === 'object' ? raw.user : {}) as Record<string, unknown>;
    if (type === 'cancel') {
      if (pkOpen?.id === id) pkOpen.end(null); // the page gave up waiting (it has its own answer for that)
      return;
    }
    void (async () => {
      const s = state ?? (await refresh());
      const on = !!s && s.prefs.passkeys && ownTop();
      if (type === 'available') return toPage(id, { yes: on });
      if (!on) return toPage(id, { action: 'native' });
      if (type === 'create') {
        return pkCreate(id, {
          rpId: str(raw.rpId, 253),
          rpName: str(raw.rpName, 120),
          user: { id: str(user.id), name: str(user.name, 256), displayName: str(user.displayName, 256) },
          challenge: str(raw.challenge, 2048),
          algs: Array.isArray(raw.algs) ? raw.algs.filter((a): a is number => typeof a === 'number').slice(0, 32) : [],
          exclude: list(raw.exclude),
          attachment: str(raw.attachment, 32),
        });
      }
      if (type === 'get') return pkGet(id, { rpId: str(raw.rpId, 253), challenge: str(raw.challenge, 2048), allow: list(raw.allow), conditional: raw.conditional === true });
      toPage(id, { action: 'native' });
    })();
  });
  // Tells the page-side script that requests can be answered from now on.
  if (pageOrigin !== 'null') window.postMessage({ tag: PK_TAG, dir: 'in', type: 'ready' }, pageOrigin);

  /**
   * The vault was unlocked (in KaiPass's own window) while this page was showing "locked": redraw
   * what is on screen with the logins, instead of leaving the stale message until a reload.
   */
  async function onUnlocked() {
    const wasLocked = !state || state.locked;
    const s = await refresh();
    if (!s || s.locked || !wasLocked) return;
    pkRetry?.();
    if (field && field.isConnected && (panel.style.display === 'block' || document.activeElement === field)) await openPanel();
    await onPageChange();
  }
  // ---- filling a box by hand: the keyboard shortcut, or "Điền bằng KaiPass" in the right-click menu ----

  let contextTarget: { box: HTMLInputElement | HTMLTextAreaElement; at: number } | null = null;
  document.addEventListener(
    'contextmenu',
    (e) => {
      const t = e.composedPath()[0];
      if (e.isTrusted && (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement)) contextTarget = { box: t, at: Date.now() };
    },
    true,
  );
  /** The focused element, looking inside open shadow roots. */
  const focused = (): Element | null => {
    let a: Element | null = document.activeElement;
    while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
    return a;
  };
  function manualFill() {
    const fromMenu = contextTarget && Date.now() - contextTarget.at < 30_000 ? contextTarget.box : null;
    contextTarget = null;
    const active = document.hasFocus() ? focused() : null;
    const target = fromMenu ?? (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null);
    if (!target || !target.isConnected || !visible(target)) return;
    field = target;
    mount();
    clearInterval(ticker);
    ticker = setInterval(place, 200);
    void openPanel(true);
  }

  chrome.runtime.onMessage.addListener((msg: { type?: string; id?: string }) => {
    if (msg?.type === 'unlocked') void onUnlocked();
    if (msg?.type === 'manualFill') manualFill();
    if (msg?.type === 'ssoWait' && isTop) waitForSso();
    if (msg?.type === 'saveWait' && isTop) {
      // A card typed into a payment provider's frame on this page.
      setTimeout(() => {
        if (document.visibilityState !== 'visible') return;
        void ask<SavePromptReply>({ type: 'pendingSave' }).then((reply) => reply?.prompt && showSaveCard(reply));
      }, 900);
    }
    if (msg?.type === 'ssoShow' && isTop && msg.id) {
      // "Điền" in the toolbar popup on a "Sign in with Google" login: point at the button (the
      // page has no click of the user's to press it with).
      void refresh().then((s) => {
        const item = s?.items.find((i) => i.id === msg.id && i.sso);
        if (item) useSso(item, false);
      });
    }
  });
  // Also when coming back to this window, in case the message was missed.
  addEventListener('focus', () => state?.locked && void onUnlocked());

  // Login forms often appear after the page loads (single-page apps, modals).
  let pending: ReturnType<typeof setTimeout> | undefined;
  new MutationObserver(() => {
    clearTimeout(pending);
    pending = setTimeout(() => void onPageChange(), 400);
  }).observe(document.documentElement, { childList: true, subtree: true });
  if (isTop) {
    void ask<SavePromptReply>({ type: 'pendingSave' }).then((reply) => {
      if (reply?.prompt) showSaveCard(reply);
      else void onPageChange();
    });
  } else {
    void onPageChange();
  }
})();
