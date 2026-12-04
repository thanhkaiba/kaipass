/**
 * Imports passwords exported as CSV by Chrome / Google Password Manager, Edge, Firefox, Safari,
 * Bitwarden and LastPass. Columns are recognised by their header names, so the order does not matter.
 */
import { normalizeOtp } from './totp';
import type { ItemDraft, Vault } from './vault';

/** Splits RFC 4180 CSV: quoted fields may hold commas, quotes ("") and line breaks. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** Header names each exporter uses for the same thing, lower-cased. */
const COLUMNS = {
  title: ['name', 'title'],
  url: ['url', 'login_uri', 'website', 'web site', 'uri'],
  username: ['username', 'login_username', 'user name', 'login', 'email'],
  password: ['password', 'login_password'],
  otp: ['totp', 'login_totp', 'otpauth', 'otp'],
  notes: ['note', 'notes', 'extra', 'comments'],
  folder: ['folder', 'grouping', 'group'],
  favorite: ['favorite', 'fav'],
  type: ['type'],
} as const;

export interface CsvImport {
  items: number;
  /** Already in the vault, identical: not added again. */
  same: number;
  /** Rows that were not logins (Bitwarden cards and notes are skipped) or had nothing in them. */
  skipped: number;
}

export class CsvFormatError extends Error {}

function titleFrom(url: string): string {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Turns the rows into items, without touching any vault. */
export function csvToDrafts(text: string): { drafts: (ItemDraft & { folderName: string })[]; skipped: number } {
  const [head, ...rows] = parseCsv(text);
  if (!head) throw new CsvFormatError('File CSV trống');
  const names = head.map((h) => h.trim().toLowerCase());
  const col = (key: keyof typeof COLUMNS) => names.findIndex((n) => (COLUMNS[key] as readonly string[]).includes(n));
  const at = Object.fromEntries((Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).map((k) => [k, col(k)])) as Record<keyof typeof COLUMNS, number>;
  if (at.password < 0 || (at.url < 0 && at.username < 0)) {
    throw new CsvFormatError('Không nhận ra file này. Cần file CSV mật khẩu xuất từ Chrome, Google, Edge, Firefox, Bitwarden hoặc LastPass.');
  }
  const get = (r: string[], k: keyof typeof COLUMNS) => (at[k] >= 0 ? (r[at[k]] ?? '').trim() : '');
  const drafts: (ItemDraft & { folderName: string })[] = [];
  let skipped = 0;
  for (const r of rows) {
    const type = get(r, 'type').toLowerCase();
    const url = get(r, 'url');
    const username = get(r, 'username');
    const password = r[at.password] ?? '';
    // Bitwarden exports cards and secure notes in the same file; LastPass marks notes with url "http://sn".
    if ((type && type !== 'login') || url === 'http://sn' || (!password && !username)) {
      skipped++;
      continue;
    }
    let otp = '';
    const rawOtp = get(r, 'otp');
    if (rawOtp) {
      try {
        otp = normalizeOtp(rawOtp);
      } catch {
        otp = '';
      }
    }
    drafts.push({
      type: 'login',
      title: get(r, 'title') || titleFrom(url) || username,
      username,
      password,
      url,
      notes: get(r, 'notes'),
      otp,
      fields: [],
      tags: [],
      favorite: ['1', 'true', 'yes'].includes(get(r, 'favorite').toLowerCase()),
      folderId: '',
      folderName: get(r, 'folder'),
    });
  }
  return { drafts, skipped };
}

/** Adds the file's logins to the vault; identical ones already there are left alone. */
export function importCsv(vault: Vault, text: string): CsvImport {
  const { drafts, skipped } = csvToDrafts(text);
  const key = (i: Pick<ItemDraft, 'title' | 'username' | 'password' | 'url'>) => JSON.stringify([i.username, i.password, i.url.replace(/\/+$/, '')]);
  const have = new Set(vault.items().filter((i) => !i.trashed).map(key));
  const folderByName = new Map<string, string>();
  for (const f of vault.folders()) if (!folderByName.has(f.name)) folderByName.set(f.name, f.id);
  const result: CsvImport = { items: 0, same: 0, skipped };
  for (const { folderName, ...d } of drafts) {
    if (have.has(key(d))) {
      result.same++;
      continue;
    }
    let folderId = '';
    if (folderName) {
      folderId = folderByName.get(folderName) ?? vault.createFolder(folderName);
      folderByName.set(folderName, folderId);
    }
    vault.upsert({ ...d, folderId });
    have.add(key(d));
    result.items++;
  }
  return result;
}
