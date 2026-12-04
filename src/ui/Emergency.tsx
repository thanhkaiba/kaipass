/**
 * Emergency access, both sides: the vault owner naming trusted people (Settings), and a trusted
 * person opening the vault with their emergency code (first screen). See lib/emergency.ts.
 */
import { useEffect, useRef, useState } from 'react';
import {
  addContact,
  buildEmergencyKit,
  emergencyFile,
  EMERGENCY_FILE,
  kitFileName,
  listContacts,
  openWithCode,
  parseEmergencyFile,
  removeContact,
  type EmergencyContact,
} from '../lib/emergency';
import { extractKey, keyFromFile } from '../lib/recoveryKit';
import type { Session } from '../lib/session';
import { Vault } from '../lib/vault';
import { downloadBytes, errorText, Icon, IconButton, PasswordPrompt, TextInput, useToast } from './bits';
import { Setting } from './Settings';

const INACTIVE_URL = 'https://myaccount.google.com/inactive';

/** Settings → Bảo mật: who may open the vault if something happens to the owner. */
export function EmergencySettings({ session }: { session: Session }) {
  const toast = useToast();
  const [contacts, setContacts] = useState<EmergencyContact[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [owner, setOwner] = useState('');
  const [asking, setAsking] = useState(false);
  const [made, setMade] = useState<{ name: string; file: string } | null>(null);
  const drive = session.meta.mode === 'drive';
  useEffect(() => {
    void listContacts().then(setContacts);
  }, []);
  if (!contacts) return null;

  const downloadFile = () =>
    downloadBytes(EMERGENCY_FILE, JSON.stringify(emergencyFile(contacts)), 'application/json');

  return (
    <>
      <Setting
        icon="shield"
        on={contacts.length > 0}
        title="Truy cập khẩn cấp"
        info="Cho người bạn tin cậy mở được vault nếu bạn gặp chuyện. Người đó giữ một mã khẩn cấp; vault và file khẩn cấp vẫn nằm trên Drive của bạn, mã một mình không mở được gì. Google chỉ giao Drive cho họ khi tài khoản của bạn không hoạt động trong thời gian bạn chọn (Trình quản lý tài khoản không hoạt động), và báo trước cho bạn."
        sub={contacts.length ? contacts.map((c) => c.name).join(', ') : 'Chưa có ai'}
      >
        <button type="button" onClick={() => setAdding(!adding)} aria-expanded={adding}>
          Thêm người
        </button>
      </Setting>
      {(adding || made || contacts.length > 0) && (
        <div className="setting-panel" data-testid="emergency">
          {made && (
            <p className="ok small" role="status">
              <Icon name="download" />
              <span>
                Đã tải về <b>{made.file}</b>. Đưa file này (hoặc bản in) cho {made.name} cất giữ.
              </span>
            </p>
          )}
          {contacts.length > 0 && (
            <ul className="site-rules">
              {contacts.map((c) => (
                <li key={c.id}>
                  <span className="grow">
                    <b>{c.name}</b> <span className="muted small">· từ {new Date(c.created).toLocaleDateString('vi-VN')}</span>
                  </span>
                  <IconButton
                    icon="trash"
                    tone="danger"
                    label={`Thu hồi mã của ${c.name}`}
                    onClick={() =>
                      window.confirm(`Thu hồi mã khẩn cấp của ${c.name}? Mã họ đang giữ sẽ không dùng được nữa.`) &&
                      void removeContact(c.id, session.drive)
                        .then(listContacts)
                        .then((next) => {
                          setContacts(next);
                          setMade(null);
                          toast(`Đã thu hồi mã của ${c.name}`);
                        })
                    }
                  />
                </li>
              ))}
            </ul>
          )}
          {adding && (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (name.trim()) setAsking(true);
              }}
            >
              <TextInput label="Tên người được tin cậy" value={name} onChange={setName} placeholder="Ví dụ: Mẹ, anh Hai" autoFocus />
              <TextInput label="Tên của bạn trên trang gửi họ" value={owner} onChange={setOwner} placeholder="Để họ biết đây là của ai" />
              <div className="buttons">
                <button type="submit" className="primary" disabled={!name.trim()}>
                  Tạo mã khẩn cấp
                </button>
                <button type="button" onClick={() => setAdding(false)}>
                  Huỷ
                </button>
              </div>
            </form>
          )}
          {contacts.length > 0 &&
            (drive ? (
              <p className="small">
                <Icon name="info" /> Để Google giao Drive cho {contacts.length > 1 ? 'họ' : contacts[0].name} khi bạn không còn dùng tài khoản, bật{' '}
                <a href={INACTIVE_URL} target="_blank" rel="noreferrer">
                  Trình quản lý tài khoản không hoạt động
                </a>{' '}
                và thêm email của họ, chia sẻ Google Drive.
              </p>
            ) : (
              <p className="small">
                <Icon name="info" /> Vault này chỉ ở trên thiết bị. Cất file khẩn cấp cùng một bản sao lưu vault (.kdbx) ở nơi người thân lấy được khi cần.{' '}
                <button type="button" className="link" onClick={downloadFile}>
                  Tải file khẩn cấp
                </button>
              </p>
            ))}
        </div>
      )}
      {asking && (
        <PasswordPrompt
          title={`Mã khẩn cấp cho ${name.trim()}`}
          icon="shield"
          action="Tạo mã"
          onClose={() => setAsking(false)}
          check={async (pw) => {
            if (!(await session.vault.checkPassword(pw))) throw new Error('Master password không đúng');
            const { contact, code } = await addContact(name, pw, session.drive);
            const file = kitFileName(contact.name);
            downloadBytes(file, await buildEmergencyKit(contact.name, code, owner.trim(), drive), 'text/html');
            setContacts(await listContacts());
            setMade({ name: contact.name, file });
            setName('');
            setAdding(false);
            setAsking(false);
          }}
        />
      )}
    </>
  );
}

/** First screen → "Truy cập khẩn cấp": the trusted person's side. Opens the vault on this device. */
export function EmergencyOpen({ onOpened, busy }: { onOpened: (vault: Vault, password: string) => Promise<void>; busy: boolean }) {
  const [vaultFile, setVaultFile] = useState<File | null>(null);
  const [emergency, setEmergency] = useState<File | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const kit = useRef<HTMLInputElement>(null);

  const open = async () => {
    setError('');
    setWorking(true);
    try {
      if (!vaultFile) throw new Error('Chưa chọn file vault (kaipass.kdbx)');
      if (!emergency) throw new Error(`Chưa chọn file khẩn cấp (${EMERGENCY_FILE})`);
      const key = extractKey(code);
      if (!key) throw new Error('Mã khẩn cấp có 30 ký tự, dạng XXXXX-XXXXX-…');
      const { password } = await openWithCode(parseEmergencyFile(await emergency.text()), key);
      await onOpened(await Vault.open(await vaultFile.arrayBuffer(), password), password);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="stack" data-testid="emergency-open">
      <p className="muted small">Dùng mã khẩn cấp người thân đã giao cho bạn. Vault sẽ mở và lưu trên thiết bị này.</p>
      <div className="field">
        <label htmlFor="em-vault">File vault (kaipass.kdbx)</label>
        <input id="em-vault" type="file" accept=".kdbx" onChange={(e) => setVaultFile(e.target.files?.[0] ?? null)} />
      </div>
      <div className="field">
        <label htmlFor="em-file">File khẩn cấp ({EMERGENCY_FILE})</label>
        <input id="em-file" type="file" accept=".json,application/json" onChange={(e) => setEmergency(e.target.files?.[0] ?? null)} />
      </div>
      <TextInput label="Mã khẩn cấp" value={code} onChange={setCode} placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" mono />
      <input
        ref={kit}
        type="file"
        accept=".html,.htm,.txt,image/*"
        className="sr-only"
        aria-label="Trang truy cập khẩn cấp"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          const found = await keyFromFile(f).catch(() => undefined);
          if (found) setCode(found);
          else setError('Không thấy mã khẩn cấp trong file này');
        }}
      />
      <button type="button" className="link" onClick={() => kit.current?.click()}>
        Lấy mã từ trang khẩn cấp đã lưu hoặc ảnh chụp bản in
      </button>
      <button type="button" className="primary" disabled={busy || working || !vaultFile || !emergency || !code} onClick={() => void open()}>
        {working || busy ? 'Đang mở…' : 'Mở vault'}
      </button>
      {error && (
        <p className="error" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
}
