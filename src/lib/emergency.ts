/**
 * Emergency access: letting someone you trust open your vault if something happens to you.
 *
 * KaiPass has no server to hold a request for N days, so the waiting period comes from Google:
 * its Inactive Account Manager hands your Drive to the people you name once your account has
 * been unused for the months you choose, after warning you by email and phone. KaiPass splits
 * the way in between two places:
 *
 *  - the trusted person keeps an emergency code (an emergency kit page, printed or saved), given
 *    to them now;
 *  - the vault and an emergency file (the master password sealed for that code, like the
 *    recovery key) stay on your Drive, next to the vault.
 *
 * Neither half opens anything alone. Removing a person deletes their entry from the file, so
 * their code stops working at once; changing the master password re-seals every entry, so the
 * codes keep working.
 */
import QRCode from 'qrcode';
import type { Drive } from './drive';
import { createRecord, recoverPassword, WrongRecoveryKey, withNewPassword, type RecoveryRecord } from './recovery';
import { kv } from './store';

export const EMERGENCY_FILE = 'kaipass-emergency.json';
const KEY = 'emergency';
const DIRTY = 'emergencyDirty';

export interface EmergencyContact {
  id: string;
  name: string;
  created: number;
  record: RecoveryRecord;
}

export interface EmergencyFile {
  v: 1;
  kind: 'kaipass-emergency';
  contacts: EmergencyContact[];
}

export class EmergencyFileError extends Error {}
export class WrongEmergencyCode extends Error {
  constructor() {
    super('Mã khẩn cấp không đúng, hoặc chủ vault đã thu hồi mã này');
  }
}

export async function listContacts(): Promise<EmergencyContact[]> {
  return (await kv.get<EmergencyContact[]>(KEY)) ?? [];
}

async function save(contacts: EmergencyContact[], drive?: Drive): Promise<void> {
  await kv.set(KEY, contacts);
  await kv.set(DIRTY, true);
  if (drive) await pushEmergency(drive).catch(() => {});
}

/** A new trusted person; returns their emergency code (shown once, in their kit). */
export async function addContact(name: string, masterPassword: string, drive?: Drive): Promise<{ contact: EmergencyContact; code: string }> {
  const clean = name.trim();
  if (!clean) throw new Error('Cần nhập tên người được tin cậy');
  const { record, recoveryKey } = await createRecord(masterPassword);
  const contact: EmergencyContact = { id: crypto.randomUUID(), name: clean, created: Date.now(), record };
  await save([...(await listContacts()), contact], drive);
  return { contact, code: recoveryKey };
}

export async function removeContact(id: string, drive?: Drive): Promise<void> {
  await save((await listContacts()).filter((c) => c.id !== id), drive);
}

/** Seals the new master password for every person. Call after every master password change. */
export async function resealEmergency(masterPassword: string, drive?: Drive): Promise<void> {
  const contacts = await listContacts();
  if (!contacts.length) return;
  await save(await Promise.all(contacts.map(async (c) => ({ ...c, record: await withNewPassword(c.record, masterPassword) }))), drive);
}

export function emergencyFile(contacts: EmergencyContact[]): EmergencyFile {
  return { v: 1, kind: 'kaipass-emergency', contacts };
}

/** Writes the file next to the vault on Drive if Drive has not seen the latest list. */
export async function pushEmergency(drive: Drive): Promise<void> {
  if (!(await kv.get<boolean>(DIRTY))) return;
  const contacts = await listContacts();
  const bytes = new TextEncoder().encode(JSON.stringify(emergencyFile(contacts))).buffer as ArrayBuffer;
  const existing = await drive.find(EMERGENCY_FILE);
  if (existing) await drive.update(existing.id, bytes);
  else if (contacts.length) await drive.create(EMERGENCY_FILE, bytes);
  await kv.del(DIRTY);
}

export function parseEmergencyFile(text: string): EmergencyFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EmergencyFileError('Đây không phải file khẩn cấp của KaiPass (kaipass-emergency.json)');
  }
  const f = parsed as Partial<EmergencyFile>;
  if (f?.kind !== 'kaipass-emergency' || f.v !== 1 || !Array.isArray(f.contacts)) {
    throw new EmergencyFileError('Đây không phải file khẩn cấp của KaiPass (kaipass-emergency.json)');
  }
  if (f.contacts.length === 0) throw new EmergencyFileError('Chủ vault đã tắt truy cập khẩn cấp: file này không còn mã nào dùng được');
  return f as EmergencyFile;
}

/** Emergency code → the vault's master password, and whose code it was. */
export async function openWithCode(file: EmergencyFile, code: string): Promise<{ password: string; name: string }> {
  for (const c of file.contacts) {
    try {
      return { password: await recoverPassword(c.record, code), name: c.name };
    } catch (e) {
      if (!(e instanceof WrongRecoveryKey)) throw e;
    }
  }
  throw new WrongEmergencyCode();
}

export function kitFileName(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30);
  return `KaiPass-khan-cap${slug ? `-${slug}` : ''}.html`;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** The page the trusted person keeps: their code, and what to do when the time comes. */
export async function buildEmergencyKit(name: string, code: string, owner: string, drive: boolean, created = new Date()): Promise<string> {
  const qr = await QRCode.toDataURL(`kaipass-emergency:${code}`, { width: 320, margin: 2, errorCorrectionLevel: 'M' });
  const who = owner ? esc(owner) : 'người đã gửi cho bạn trang này';
  const where = drive
    ? `từ Google Drive của ${who}. Nếu ${who} đã thiết lập <b>Trình quản lý tài khoản không hoạt động</b> của Google và chọn bạn, Google sẽ gửi email cho bạn đường link tải dữ liệu Drive khi tài khoản đó không được dùng trong một thời gian. Hai file nằm trong dữ liệu đó.`
    : `từ thiết bị hoặc bản sao lưu (USB, ổ cứng) ${who} để lại.`;
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="kaipass-emergency-code" content="${esc(code)}">
<title>Truy cập khẩn cấp KaiPass</title>
<style>
  body { margin: 0; padding: 40px 24px; background: #f4f6fb; color: #121826; font: 15px/1.5 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
  .sheet { max-width: 640px; margin: 0 auto; padding: 36px; background: #fff; border: 1px solid #e2e7f0; border-radius: 18px; }
  h1 { margin: 0 0 4px; font-size: 24px; }
  .sub { margin: 0 0 24px; color: #667085; }
  .box { display: flex; gap: 24px; align-items: center; padding: 20px; border: 2px dashed #cfd6e3; border-radius: 14px; }
  .key { font: 600 21px/1.6 ui-monospace, 'SF Mono', Menlo, Consolas, monospace; letter-spacing: .04em; word-break: break-all; }
  img { width: 160px; height: 160px; flex: none; }
  ol { padding-left: 20px; }
  li { margin-bottom: 6px; }
  code { font: 13px ui-monospace, Menlo, Consolas, monospace; background: #f1f3f8; padding: 1px 5px; border-radius: 5px; }
  .warn { margin-top: 20px; padding: 12px 14px; border-radius: 10px; background: #fff6e0; color: #7a4a00; }
  .meta { margin-top: 18px; color: #98a2b3; font-size: 13px; }
  @media print { body { background: #fff; padding: 0; } .sheet { border: none; } }
</style>
</head>
<body>
<div class="sheet">
  <h1>Truy cập khẩn cấp KaiPass</h1>
  <p class="sub">Dành cho ${esc(name)}, do ${who} tin cậy giao.</p>
  <div class="box">
    <img src="${qr}" alt="Mã QR của mã khẩn cấp">
    <div>
      <div style="color:#667085;font-size:13px;margin-bottom:4px">Mã khẩn cấp</div>
      <div class="key">${esc(code)}</div>
    </div>
  </div>
  <p>Mã này một mình không mở được gì. Chỉ dùng khi ${who} không thể tự mở vault của mình.</p>
  <ol>
    <li>Lấy hai file <code>kaipass.kdbx</code> và <code>kaipass-emergency.json</code> ${where}</li>
    <li>Mở KaiPass trên một trình duyệt hoặc thiết bị chưa có vault (có thể dùng cửa sổ ẩn danh), chọn <b>Truy cập khẩn cấp</b>.</li>
    <li>Chọn hai file đó, rồi chọn chính trang này (hoặc ảnh chụp bản in, hoặc gõ mã ở trên).</li>
    <li>Vault mở ra trên thiết bị đó. Vào Cài đặt đổi master password để giữ an toàn.</li>
  </ol>
  <div class="warn">Cất trang này ở nơi an toàn như giấy tờ quan trọng. ${who} có thể thu hồi mã này bất cứ lúc nào trong Cài đặt của KaiPass.</div>
  <p class="meta">Tạo lúc ${esc(created.toLocaleString('vi-VN'))}.</p>
</div>
</body>
</html>
`;
}
