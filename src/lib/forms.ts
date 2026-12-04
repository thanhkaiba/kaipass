/**
 * Cards and addresses for payment and address forms on web pages. Card items keep the card in
 * named fields ("Số thẻ", "Hết hạn"…, or the English names other apps use); identity items give
 * the name, address, phone and email.
 */
import type { FormEntry, FormValues } from '../ext/match';
import type { Item, Vault } from './vault';

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();

const CARD: [keyof FormValues, RegExp][] = [
  ['number', /so the|card ?number|^number$|^so$|pan/],
  ['name', /chu the|card ?holder|holder|name on card|^name$|ten tren the/],
  ['exp', /het han|expir|^exp|valid/],
  ['csc', /cvv|cvc|csc|security code|ma bao mat/],
];

const ADDRESS: [keyof FormValues, RegExp][] = [
  ['name', /ho ten|ho va ten|full ?name|^name$|^ten$/],
  ['street', /dia chi|address|street/],
  ['tel', /dien thoai|so dt|sdt|phone|mobile|^tel/],
  ['email', /e-?mail/],
];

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
    return { id: item.id, kind: 'address', title: item.title || values.name || 'Địa chỉ', sub: [values.name, values.street].filter(Boolean).join(' · '), values };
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
