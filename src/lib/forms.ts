/**
 * Cards and addresses for payment and address forms on web pages. Card items keep the card in
 * named fields ("Số thẻ", "Hết hạn"…, or the English names other apps use); identity items give
 * the name, address, phone and email.
 */
import type { AddressToSave, FormEntry, FormValues } from '../ext/match';
import type { Item, Vault } from './vault';

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();

const CARD: [keyof FormValues, RegExp][] = [
  ['number', /so the|card ?number|^number$|^so$|pan/],
  ['name', /chu the|card ?holder|holder|name on card|^name$|ten tren the/],
  ['exp', /het han|expir|^exp|valid/],
  ['csc', /cvv|cvc|csc|security code|ma bao mat/],
];

const ADDRESS: [keyof FormValues, RegExp][] = [
  ['email', /e-?mail/],
  ['name', /ho ten|ho va ten|full ?name|^name$|^ten$|nguoi nhan/],
  ['street2', /dia chi 2|address ?(line ?)?2|street ?2/],
  ['street', /dia chi|address|street/],
  ['city', /thanh pho|quan.?huyen|city|town/],
  ['region', /^tinh\b|state|province|region/],
  ['postal', /buu chinh|postal|zip|post ?code/],
  ['country', /quoc gia|country/],
  ['tel', /dien thoai|so dt|sdt|phone|mobile|^tel/],
];

/** The vault fields an address saved from a page is kept in (matched by the rules above). */
export const ADDRESS_FIELDS: [keyof AddressToSave, string][] = [
  ['name', 'Họ tên'],
  ['street', 'Địa chỉ'],
  ['street2', 'Địa chỉ 2'],
  ['city', 'Thành phố'],
  ['region', 'Tỉnh / Bang'],
  ['postal', 'Mã bưu chính'],
  ['country', 'Quốc gia'],
  ['tel', 'Điện thoại'],
  ['email', 'Email'],
];

/** "Tan Dan, Khoai Chau": a short name for an address. */
export const addressTitle = (a: AddressToSave) => [a.street, a.city].filter(Boolean).join(', ').slice(0, 60) || 'Địa chỉ';
/** The whole address on one line. */
export const addressLine = (a: AddressToSave) => [a.name, a.street, a.street2, a.city, a.region, a.postal, a.country].filter(Boolean).join(', ');

const squash = (s: string | undefined) => fold(s ?? '').replace(/[^a-z0-9]/g, '');
/** Whether an address typed into a page is one already kept (saved as one line, or in parts). */
export function sameAddress(saved: FormValues, typed: AddressToSave): boolean {
  const a = squash(saved.street);
  const b = squash(typed.street);
  if (!a || !b || !(a === b || a.startsWith(b))) return false;
  return !saved.city || !typed.city || squash(saved.city) === squash(typed.city) || a.includes(squash(typed.city));
}

function pick(item: Item, rules: [keyof FormValues, RegExp][]): FormValues {
  const out: FormValues = {};
  for (const f of item.fields) {
    const name = fold(f.name.trim());
    const rule = rules.find(([key, re]) => !out[key] && re.test(name));
    if (rule && f.value.trim()) out[rule[0]] = f.value.trim();
  }
  return out;
}

/** Card number with spaces and dashes taken out. */
export const digitsOf = (s: string) => s.replace(/[\s-]/g, '');

export function formEntry(item: Item): FormEntry | undefined {
  if (item.trashed) return undefined;
  if (item.type === 'card') {
    const values = pick(item, CARD);
    if (values.number) values.number = digitsOf(values.number);
    if (!values.number || !/^\d{12,19}$/.test(values.number)) return undefined;
    return { id: item.id, kind: 'card', title: item.title || 'Thẻ', sub: `•••• ${values.number.slice(-4)}${values.exp ? ` · ${values.exp}` : ''}`, values };
  }
  if (item.type === 'identity') {
    const values = pick(item, ADDRESS);
    if (!values.street) return undefined;
    return { id: item.id, kind: 'address', title: item.title || values.name || 'Địa chỉ', sub: [values.name, values.street, values.city].filter(Boolean).join(' · '), values };
  }
  return undefined;
}

export function formEntries(vault: Vault): FormEntry[] {
  return vault.items().map(formEntry).filter((e): e is FormEntry => !!e);
}

/** "MM/YY" style expiry as month and year, whatever separator or year length was typed. */
export function splitExpiry(exp: string): { month: string; year: string } | undefined {
  const m = /^\s*(\d{1,2})\s*[/\-. ]\s*(\d{2}|\d{4})\s*$/.exec(exp);
  if (!m) return undefined;
  const month = m[1].padStart(2, '0');
  const year = m[2].length === 2 ? `20${m[2]}` : m[2];
  return Number(month) >= 1 && Number(month) <= 12 ? { month, year } : undefined;
}

/** The Luhn check every real card number passes: keeps order numbers and phone numbers out. */
export function luhnOk(digits: string): boolean {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function cardBrand(digits: string): string {
  if (/^4/.test(digits)) return 'Visa';
  if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/.test(digits)) return 'Mastercard';
  if (/^3[47]/.test(digits)) return 'Amex';
  if (/^35(2[89]|[3-8]\d)/.test(digits)) return 'JCB';
  if (/^9704/.test(digits)) return 'Napas';
  if (/^62/.test(digits)) return 'UnionPay';
  return 'Thẻ';
}

/** "Visa •••• 1234": what a card saved from a page is called until the user names it. */
export const cardTitle = (digits: string) => `${cardBrand(digits)} •••• ${digits.slice(-4)}`;

/** "4111 1111 1111 1111": card numbers are kept in groups of four, as printed. */
export const groupDigits = (digits: string) => digits.replace(/(\d{4})(?=\d)/g, '$1 ');

/** An expiry as MM/YY, or '' when it cannot be read. */
export function normalExpiry(exp: string | undefined): string {
  const e = exp ? splitExpiry(exp) : undefined;
  return e ? `${e.month}/${e.year.slice(2)}` : '';
}
