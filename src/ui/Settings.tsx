import { useEffect, useRef, useState, type ReactNode } from 'react';
import { openInTab, remember } from '../ext/browser';
import { defaultInlinePrefs, INLINE_PREFS_KEY, type InlinePrefs } from '../ext/match';
import { bioEnrolled, bioSupported, disableBio, enrollBio } from '../lib/bio';
import { Drive, preloadGoogle } from '../lib/drive';
import { importCsv, type CsvImport } from '../lib/csvImport';
import { AliasSetting, ManualFillSetting, SiteRulesList } from './SiteRules';
import { EmergencySettings } from './Emergency';
import { resealEmergency } from '../lib/emergency';
import { importOnePux, type ImportResult } from '../lib/onepux';
import { desktop, desktopInfo, type DesktopInfo } from '../lib/desktop';
import { isAndroid, isDesktop, isExtension, isPopup } from '../lib/platform';
import { allowClaudeCode, claudeCodeHere, claudeCodeStatus, type ClaudeCodeStatus } from '../lib/claudeCode';
import {
  aiBackend,
  autoLockMinutes,
  clipClearSeconds,
  maxSessionHours,
  reauthEnabled,
  setAiBackend,
  setAutoLockMinutes,
  setClipClearSeconds,
  setMaxSessionHours,
  setReauthEnabled,
  type AiBackend,
} from '../lib/prefs';
import { recoveryEnabled, removeRecovery, resealRecovery, setUpRecovery } from '../lib/recovery';
const kitLib = () => import('../lib/recoveryKit');
import { type Session } from '../lib/session';
import type { KdbxImport } from '../lib/vault';
import {
  CopyBtn,
  downloadBytes,
  errorText,
  Icon,
  IconButton,
  InfoTip,
  passwordProblem,
  PasswordPrompt,
  SecretInput,
  TextInput,
  useNarrow,
  useToast,
} from './bits';
import { WipeSection } from './Forgot';
import { LookSettings } from './Look';
import { AndroidAutofillSettings } from './AndroidSettings';
import { DesktopClientSetup, needsClientId, RedirectHint, rememberClientId, savedClientId } from './Setup';

export type Tab = 'security' | 'data' | 'web' | 'autofill' | 'ai' | 'look' | 'device';

export function Setting({
  icon,
  on,
  onToggle,
  title,
  info,
  sub,
  children,
}: {
  icon: string;
  on?: boolean;
  onToggle?: (v: boolean) => void;
  title: string;
  info?: string;
  sub?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="setting">
      <span className={`setting-icon${on ? ' on' : ''}`}>
        <Icon name={icon} />
      </span>
      <div className="setting-text">
        <strong>
          {title}
          {info && <InfoTip text={info} />}
        </strong>
        {sub && <div className="small">{sub}</div>}
      </div>
      {onToggle ? <Switch label={title} checked={!!on} onChange={onToggle} /> : children}
    </div>
  );
}

export function Switch({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export function Settings({
  session,
  onClose,
  onReplace,
  initialTab,
}: {
  session: Session;
  onClose: () => void;
  onReplace: (s: Session) => void;
  /** Open straight on this section; without it a phone shows the list of sections first. */
  initialTab?: Tab;
}) {
  const toast = useToast();
  const { vault, meta } = session;
  const [tab, setTab] = useState<Tab>(initialTab ?? 'security');
  // Phones show one thing at a time: the list of sections, then one section with a way back.
  const narrow = useNarrow();
  const [inMenu, setInMenu] = useState(initialTab === undefined);
  const menu = narrow && inMenu;
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [imported, setImported] = useState<ImportResult | null>(null);
  /** Another vault file being imported: chosen, waiting for its master password. */
  const [kdbxFile, setKdbxFile] = useState<File | null>(null);
  const [merged, setMerged] = useState<KdbxImport | null>(null);
  const [clientId, setClientId] = useState(savedClientId);
  const [changing, setChanging] = useState(false);
  const [oldPw, setOldPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirm, setConfirm] = useState('');
  const [lockMin, setLockMin] = useState(autoLockMinutes);
  const [clipSec, setClipSec] = useState(clipClearSeconds);
  const [maxHrs, setMaxHrs] = useState(maxSessionHours);
  const [reauth, setReauth] = useState(reauthEnabled);
  const [inline, setInline] = useState<InlinePrefs>(defaultInlinePrefs);
  const [bio, setBio] = useState(false);
  const [bioOk, setBioOk] = useState(false);
  const [hasRecovery, setHasRecovery] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [keptKey, setKeptKey] = useState(false);
  const [prompt, setPrompt] = useState<'bio' | 'recovery' | null>(null);
  /** Whether Chrome's own password manager still offers to save passwords (undefined: unknown). */
  const [chromeSaves, setChromeSaves] = useState<boolean | undefined>();
  const pux = useRef<HTMLInputElement>(null);
  const csv = useRef<HTMLInputElement>(null);
  const [csvDone, setCsvDone] = useState<CsvImport | null>(null);
  const kdbx = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void bioSupported().then(setBioOk);
    void bioEnrolled().then(setBio);
    void recoveryEnabled().then(setHasRecovery);
    if (isExtension) {
      void chrome.permissions.contains({ permissions: ['privacy'] }).then(async (has) => {
        if (!has) return setChromeSaves(true);
        const s = await chrome.privacy.services.passwordSavingEnabled.get({});
        setChromeSaves(s.value !== false);
      });
      void chrome.storage.local
        .get(INLINE_PREFS_KEY)
        .then((r) => setInline({ ...defaultInlinePrefs, ...(r[INLINE_PREFS_KEY] as Partial<InlinePrefs> | undefined) }));
    }
  }, []);

  useEffect(() => {
    if (meta.mode === 'local' && !isExtension) preloadGoogle().catch(() => {});
  }, [meta.mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !prompt && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, prompt]);

  const run = async (name: string, work: () => Promise<void>) => {
    setBusy(name);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
    }
  };

  const setInlinePref = (patch: Partial<InlinePrefs>) => {
    const next = { ...inline, ...patch };
    setInline(next);
    void chrome.storage.local.set({ [INLINE_PREFS_KEY]: next });
  };

  const importFile = (file: File | undefined) => {
    if (!file) return;
    void run('import', async () => {
      const result = await importOnePux(vault, new Uint8Array(await file.arrayBuffer()));
      await session.commit();
      setImported(result);
    });
  };

  const importCsvFile = (file: File | undefined) => {
    if (!file) return;
    void run('csv', async () => {
      const result = importCsv(vault, await file.text());
      await session.commit();
      setCsvDone(result);
    });
  };

  const exportFile = () =>
    run('export', async () => {
      const day = new Date().toISOString().slice(0, 10);
      downloadBytes(`kaipass-${day}.kdbx`, await vault.save());
    });

  const connectDrive = () => {
    const id = isDesktop ? 'desktop' : clientId.trim();
    if (!id) return setError('Cần nhập Google OAuth Client ID');
    void run('drive', async () => {
      const drive = new Drive(id);
      await drive.signIn({ choose: true });
      rememberClientId(id);
      const next = await session.moveToDrive(drive);
      toast('Đã chuyển vault lên Google Drive');
      onClose();
      onReplace(next);
    });
  };

  const changePassword = () =>
    run('password', async () => {
      if (!(await vault.checkPassword(oldPw))) throw new Error('Master password hiện tại không đúng');
      const problem = passwordProblem(newPw, confirm);
      if (problem) throw new Error(problem);
      await vault.changePassword(newPw);
      await session.commit();
      await remember(newPw, autoLockMinutes());
      await resealRecovery(newPw, session.drive);
      await resealEmergency(newPw, session.drive);
      if (bio) {
        await disableBio();
        setBio(false);
      }
      setOldPw('');
      setNewPw('');
      setConfirm('');
      setChanging(false);
      toast(bio ? 'Đã đổi master password. Hãy bật lại vân tay.' : 'Đã đổi master password');
    });

  const [kitName, setKitName] = useState('');
  const saveKit = async (key: string) => {
    const kit = await kitLib();
    setKitName(kit.kitFileName());
    downloadBytes(kit.kitFileName(), await kit.buildKit(key), 'text/html');
  };
  const printKit = async (key: string) => {
    // No print preview in the Android app: save the kit, then print it from the Files app.
    if (isAndroid) return saveKit(key);
    const url = URL.createObjectURL(new Blob([await (await kitLib()).buildKit(key)], { type: 'text/html' }));
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const checked = async (pw: string) => {
    if (!(await vault.checkPassword(pw))) throw new Error('Master password không đúng');
    return pw;
  };

  /** Asks Chrome to stop offering to save passwords, so only KaiPass asks. */
  const setChromeSaving = (offer: boolean) =>
    run('chrome', async () => {
      // Must be asked for from the click itself, before anything else is awaited.
      const granted = await chrome.permissions.request({ permissions: ['privacy'] });
      if (!granted) throw new Error('Cần cho phép quyền "privacy" để đổi cài đặt này của Chrome');
      await chrome.privacy.services.passwordSavingEnabled.set({ value: offer });
      const s = await chrome.privacy.services.passwordSavingEnabled.get({});
      if (s.levelOfControl !== 'controlled_by_this_extension' && s.value !== offer) {
        throw new Error('Cài đặt này đang bị chính sách của máy hoặc extension khác khoá');
      }
      setChromeSaves(s.value !== false);
      toast(offer ? 'Chrome sẽ hỏi lưu mật khẩu như cũ' : 'Chrome sẽ không hỏi lưu mật khẩu nữa');
    });

  type TabDef = [id: Tab, icon: string, label: string, about: string];
  const tabs: TabDef[] = [
    ['security', 'shield', 'Bảo mật', 'Vân tay, khoá khôi phục, master password, tự khoá'],
    ['data', 'folder', 'Dữ liệu', 'Google Drive, nhập từ 1Password, sao lưu'],
    ...(isExtension ? ([['web', 'puzzle', 'Gợi ý trên web', 'Biểu tượng và thẻ gợi ý trên trang']] as TabDef[]) : []),
    ...(isAndroid ? ([['autofill', 'key', 'Tự điền', 'Điền mật khẩu và OTP vào app, trình duyệt']] as TabDef[]) : []),
    ['ai', 'sparkle', 'Claude AI', claudeCodeHere ? 'API key hoặc Claude Code, mô hình' : 'API key và mô hình'],
    ['look', 'image', 'Giao diện', 'Giao diện, bộ icon, màu'],
    ['device', 'device', 'Thiết bị', 'Xoá dữ liệu trên thiết bị này'],
  ];
  const sectionLabel = tabs.find((t) => t[0] === tab)?.[2] ?? 'Cài đặt';

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal full settings-modal" role="dialog" aria-modal="true" aria-label="Cài đặt">
        <header>
          {narrow && !inMenu ? (
            <IconButton icon="back" label="Quay lại Cài đặt" onClick={() => setInMenu(true)} />
          ) : (
            <span className="modal-icon">
              <Icon name="settings" />
            </span>
          )}
          <h2>{narrow && !inMenu ? sectionLabel : 'Cài đặt'}</h2>
          <IconButton icon="x" label="Đóng" onClick={onClose} />
        </header>
        <div className="modal-body">
          <div className={`settings ${menu ? 'at-menu' : 'at-section'}`}>
            <nav className="settings-tabs" aria-label="Mục cài đặt">
              {tabs.map(([id, icon, label, about]) => (
                <button
                  type="button"
                  key={id}
                  className={`nav-item${tab === id ? ' active' : ''}`}
                  aria-current={tab === id}
                  aria-label={label}
                  onClick={() => {
                    setTab(id);
                    setInMenu(false);
                    setError('');
                  }}
                >
                  <span className="nav-icon">
                    <Icon name={icon} />
                  </span>
                  <span className="grow nav-text">
                    <span>{label}</span>
                    <small>{about}</small>
                  </span>
                  <span className="nav-chevron">
                    <Icon name="arrow" />
                  </span>
                </button>
              ))}
            </nav>

            <div className="settings-body">
              {error && (
                <p className="error" role="alert">
                  <Icon name="alert" />
                  <span>{error}</span>
                </p>
              )}

              {tab === 'security' && (
                <>
                  <div className="group">
                    <Setting
                      icon="finger"
                      on={bio}
                      title="Vân tay / mật khẩu máy"
                      info={
                        isDesktop
                          ? 'App máy tính: mở khoá bằng Touch ID trên máy Mac. Trên Windows và Linux, dùng bản web trong trình duyệt nếu cần Windows Hello.'
                          : 'Mở khoá bằng Touch ID, Windows Hello, vân tay điện thoại hoặc PIN của máy. Chỉ áp dụng cho thiết bị này.'
                      }
                      sub={bio ? 'Đang bật' : bioOk ? 'Tắt' : 'Thiết bị không hỗ trợ'}
                    >
                      {isPopup && !bio ? (
                        <button type="button" onClick={openInTab} data-tip="Hộp vân tay sẽ làm cửa sổ nhỏ đóng lại">
                          Bật trong tab
                        </button>
                      ) : (
                        <Switch
                          label="Vân tay / mật khẩu máy"
                          checked={bio}
                          disabled={!bio && !bioOk}
                          onChange={(on) => {
                            if (on) setPrompt('bio');
                            else
                              void disableBio().then(() => {
                                setBio(false);
                                toast('Đã tắt mở khoá bằng vân tay');
                              });
                          }}
                        />
                      )}
                    </Setting>

                    <Setting
                      icon="key"
                      on={hasRecovery}
                      title="Khoá khôi phục"
                      info="Cách duy nhất để mở lại vault khi quên master password. Ai có khoá này và quyền vào Drive (hoặc thiết bị) của bạn sẽ mở được vault."
                      sub={hasRecovery ? 'Đã tạo' : 'Chưa tạo'}
                    >
                      {hasRecovery && !newKey && (
                        <IconButton
                          icon="trash"
                          tone="danger"
                          label="Tắt khoá khôi phục"
                          onClick={() =>
                            window.confirm('Tắt khoá khôi phục? Quên master password sẽ không còn cách nào mở lại vault.') &&
                            void removeRecovery(session.drive).then(() => setHasRecovery(false))
                          }
                        />
                      )}
                      <button type="button" onClick={() => setPrompt('recovery')} disabled={!!busy}>
                        {hasRecovery ? 'Tạo khoá mới' : 'Tạo'}
                      </button>
                    </Setting>

                    {newKey && (
                      <div className="setting-panel">
                        <div
                          className="recovery-key"
                          data-testid="recovery-key"
                          ref={(el) => el?.scrollIntoView({ block: 'center', behavior: 'smooth' })}
                        >
                          <p className="ok small">
                            <Icon name="download" />
                            <span>
                              Đã tải về <b>{kitName}</b>. Lúc quên master password, chỉ cần chọn file này (hoặc ảnh
                              chụp bản in) là mở được vault.
                            </span>
                          </p>
                          <p className="warn small">
                            <Icon name="alert" />
                            <span>Cất file ở nơi khác Google Drive chứa vault (USB, máy khác) hoặc in ra giấy.</span>
                          </p>
                          <div className="key-box">
                            <code className="key mono">
                              {/* Breaks only between the two halves, never inside a group. */}
                              <span>{newKey.slice(0, 18)}</span>
                              <span>{newKey.slice(18)}</span>
                            </code>
                            <CopyBtn value={newKey} secret what="khoá khôi phục" />
                          </div>
                          <div className="actions">
                            <button type="button" onClick={() => void saveKit(newKey)}>
                              <Icon name="download" /> Tải lại
                            </button>
                            <button type="button" onClick={() => void printKit(newKey)}>
                              <Icon name="external" /> Mở để in
                            </button>
                          </div>
                          <label className="check">
                            <input type="checkbox" checked={keptKey} onChange={(e) => setKeptKey(e.target.checked)} />
                            Tôi đã cất khoá này ở nơi an toàn
                          </label>
                          <button type="button" className="primary" disabled={!keptKey} onClick={() => setNewKey('')}>
                            Xong
                          </button>
                        </div>
                      </div>
                    )}

                    <EmergencySettings session={session} />

                    <Setting icon="lock" title="Master password">
                      <button type="button" onClick={() => setChanging(!changing)} aria-expanded={changing}>
                        Đổi
                      </button>
                    </Setting>
                    {changing && (
                      <div className="setting-panel">
                        <SecretInput label="Master password hiện tại" value={oldPw} onChange={setOldPw} autoComplete="current-password" autoFocus />
                        <SecretInput label="Master password mới" value={newPw} onChange={setNewPw} autoComplete="new-password" />
                        <SecretInput label="Nhập lại" value={confirm} onChange={setConfirm} autoComplete="new-password" />
                        <button type="button" className="primary" onClick={() => void changePassword()} disabled={!!busy || !oldPw || !newPw}>
                          {busy === 'password' ? 'Đang đổi…' : 'Đổi master password'}
                        </button>
                      </div>
                    )}

                    <Setting icon="clock" title="Tự khoá" info={
                        isExtension
                          ? 'Khoá vault khi máy tính không được dùng trong khoảng thời gian này, hoặc ngay khi máy khoá màn hình. Đang làm việc trên máy thì KaiPass không tự khoá giữa chừng.'
                          : 'Khoá vault khi không dùng trong khoảng thời gian này.'
                      }>
                      <select
                        id="autolock"
                        aria-label="Khoá sau khi không dùng"
                        value={lockMin}
                        style={{ width: 'auto' }}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setLockMin(v);
                          setAutoLockMinutes(v);
                        }}
                      >
                        <option value={1}>1 phút</option>
                        <option value={5}>5 phút</option>
                        <option value={10}>10 phút</option>
                        <option value={30}>30 phút</option>
                        <option value={0}>Không</option>
                      </select>
                    </Setting>

                    <Setting icon="clock" title="Phiên tối đa" info="Tự khoá vault sau khoảng thời gian này kể từ lúc mở, dù có đang dùng. 0 là không giới hạn.">
                      <select
                        aria-label="Phiên tối đa"
                        value={maxHrs}
                        style={{ width: 'auto' }}
                        onChange={(e) => { const v = Number(e.target.value); setMaxHrs(v); setMaxSessionHours(v); }}
                      >
                        <option value={1}>1 giờ</option>
                        <option value={2}>2 giờ</option>
                        <option value={4}>4 giờ</option>
                        <option value={8}>8 giờ</option>
                        <option value={0}>Không</option>
                      </select>
                    </Setting>

                    <Setting icon="copy" title="Xoá clipboard" info="Tự xoá mật khẩu khỏi clipboard sau khoảng thời gian này. Clipboard cũng bị xoá khi vault khoá.">
                      <select
                        aria-label="Xoá clipboard"
                        value={clipSec}
                        style={{ width: 'auto' }}
                        onChange={(e) => { const v = Number(e.target.value); setClipSec(v); setClipClearSeconds(v); }}
                      >
                        <option value={10}>10 giây</option>
                        <option value={30}>30 giây</option>
                        <option value={60}>1 phút</option>
                        <option value={120}>2 phút</option>
                        <option value={0}>Không</option>
                      </select>
                    </Setting>

                    <Setting icon="lock" title="Xác thực khi xem" on={reauth} onToggle={(v) => { setReauth(v); setReauthEnabled(v); }} info="Yêu cầu nhập lại master password trước khi hiện mật khẩu hoặc mã bí mật. Sau khi xác thực, bạn không cần nhập lại trong 1 phút." />
                  </div>
                </>
              )}

              {tab === 'data' && (
                <>
                  {isPopup && (
                    <p className="note">
                      <Icon name="info" />
                      <span>
                        Cửa sổ nhỏ đóng khi chọn file.{' '}
                        <button type="button" className="link" onClick={openInTab}>
                          Mở KaiPass trong tab
                        </button>
                      </span>
                    </p>
                  )}
                  <div className="group">
                    {meta.mode === 'drive' ? (
                      <Setting
                        icon="cloud"
                        on
                        title="Google Drive"
                        info="Vault đồng bộ với file kaipass.kdbx trên Google Drive của bạn."
                        sub={meta.lastSync ? `Đồng bộ lúc ${new Date(meta.lastSync).toLocaleString('vi-VN')}` : 'Chưa đồng bộ'}
                      >
                        <IconButton
                          icon="refresh"
                          label="Đồng bộ ngay"
                          onClick={() => void session.sync(true)}
                          disabled={session.status === 'syncing'}
                        />
                      </Setting>
                    ) : (
                      <>
                        <Setting icon="device" title="Chỉ trên thiết bị này" info="Chuyển lên Google Drive để dùng trên máy khác và điện thoại.">
                          <button type="button" onClick={connectDrive} disabled={!!busy}>
                            <Icon name="cloud" /> {busy === 'drive' ? 'Đang kết nối…' : 'Chuyển lên Google Drive'}
                          </button>
                        </Setting>
                        {isDesktop && <DesktopClientSetup />}
                        {(needsClientId || isExtension) && !isDesktop && (
                          <div className="setting-panel">
                            {needsClientId && (
                              <TextInput
                                label="Google OAuth Client ID"
                                value={clientId}
                                onChange={setClientId}
                                placeholder="1234567890-abc.apps.googleusercontent.com"
                                mono
                              />
                            )}
                            <RedirectHint />
                          </div>
                        )}
                      </>
                    )}

                    <Setting
                      icon="upload"
                      title="Nhập từ 1Password"
                      info="Trong app 1Password trên máy tính: File → Export → định dạng 1PUX. Nhập xong nhớ xoá file đó (nó chứa mật khẩu chưa mã hoá)."
                    >
                      <input
                        ref={pux}
                        type="file"
                        accept=".1pux"
                        aria-label="File .1pux"
                        className="sr-only"
                        disabled={!!busy}
                        onChange={(e) => {
                          importFile(e.target.files?.[0]);
                          e.target.value = '';
                        }}
                      />
                      <button type="button" onClick={() => pux.current?.click()} disabled={!!busy}>
                        {busy === 'import' ? 'Đang nhập…' : 'Chọn file .1pux'}
                      </button>
                    </Setting>
                    {imported && (
                      <div className="setting-panel">
                        <div className="ok" role="status">
                          <Icon name="check" />
                          <span>
                            Đã nhập {imported.items} mục và {imported.attachments} file đính kèm.
                            {imported.skipped.length > 0 && (
                              <>
                                {' '}
                                Bỏ qua {imported.skipped.length} mục lỗi:
                                <ul>
                                  {imported.skipped.map((s) => (
                                    <li key={s}>{s}</li>
                                  ))}
                                </ul>
                              </>
                            )}
                          </span>
                        </div>
                      </div>
                    )}

                    <Setting
                      icon="upload"
                      title="Nhập từ Chrome, Google, Bitwarden…"
                      info="File CSV mật khẩu xuất từ Chrome hoặc Google Password Manager (passwords.google.com → Cài đặt → Xuất mật khẩu), Edge, Firefox, Safari, Bitwarden hoặc LastPass. Mục đã có sẵn giống hệt thì không nhập lại. Nhập xong nhớ xoá file CSV (nó chứa mật khẩu chưa mã hoá)."
                    >
                      <input
                        ref={csv}
                        type="file"
                        accept=".csv,text/csv"
                        aria-label="File .csv"
                        className="sr-only"
                        disabled={!!busy}
                        onChange={(e) => {
                          importCsvFile(e.target.files?.[0]);
                          e.target.value = '';
                        }}
                      />
                      <button type="button" onClick={() => csv.current?.click()} disabled={!!busy}>
                        {busy === 'csv' ? 'Đang nhập…' : 'Chọn file .csv'}
                      </button>
                    </Setting>
                    {csvDone && (
                      <div className="setting-panel">
                        <div className="ok" role="status">
                          <Icon name="check" />
                          <span>
                            {csvDone.items > 0 ? `Đã nhập ${csvDone.items} đăng nhập.` : 'Không có đăng nhập mới để nhập.'}
                            {csvDone.same > 0 && ` ${csvDone.same} mục đã có sẵn nên không nhập lại.`}
                            {csvDone.skipped > 0 && ` Bỏ qua ${csvDone.skipped} dòng không phải đăng nhập.`} Nhớ xoá file CSV.
                          </span>
                        </div>
                      </div>
                    )}

                    <Setting
                      icon="upload"
                      title="Nhập từ file KaiPass / KeePass"
                      info="Gộp các mục của một file .kdbx khác vào vault này, ví dụ vault của một tài khoản Google khác: ở tài khoản đó vào Cài đặt → Dữ liệu → Tải .kdbx, rồi chọn file ở đây và nhập master password của file đó. Mục đã có sẵn giống hệt thì không nhập lại."
                    >
                      <input
                        ref={kdbx}
                        type="file"
                        accept=".kdbx"
                        aria-label="File vault khác"
                        className="sr-only"
                        disabled={!!busy}
                        onChange={(e) => {
                          setKdbxFile(e.target.files?.[0] ?? null);
                          e.target.value = '';
                        }}
                      />
                      <button type="button" onClick={() => kdbx.current?.click()} disabled={!!busy}>
                        Chọn file .kdbx
                      </button>
                    </Setting>
                    {merged && (
                      <div className="setting-panel">
                        <div className="ok" role="status">
                          <Icon name="check" />
                          <span>
                            {merged.items > 0
                              ? `Đã nhập ${merged.items} mục${merged.attachments > 0 ? ` và ${merged.attachments} file đính kèm` : ''}.`
                              : 'Không có mục mới để nhập.'}
                            {merged.same > 0 && ` ${merged.same} mục đã có sẵn nên không nhập lại.`}
                          </span>
                        </div>
                      </div>
                    )}

                    <Setting icon="download" title="Sao lưu" info="File .kdbx vẫn được mã hoá bằng master password, mở được bằng KeePassXC, KeePassium, KeePassDX.">
                      <button type="button" onClick={() => void exportFile()} disabled={!!busy} aria-label="Tải file .kdbx">
                        Tải .kdbx
                      </button>
                    </Setting>
                  </div>
                </>
              )}

              {tab === 'autofill' && <AndroidAutofillSettings />}

              {tab === 'web' && (
                <div className="group">
                  <Setting icon="key" title="Biểu tượng trong ô đăng nhập" info="Hiện biểu tượng KaiPass và danh sách tài khoản khi bấm vào ô đăng nhập.">
                    <Switch label="Biểu tượng trong ô đăng nhập" checked={inline.icon} onChange={(v) => setInlinePref({ icon: v })} />
                  </Setting>
                  <Setting icon="sparkle" title="Thẻ gợi ý phía trên" info="Hiện thẻ gợi ý tài khoản ở giữa phía trên khi trang có ô đăng nhập.">
                    <Switch label="Thẻ gợi ý phía trên" checked={inline.toast} onChange={(v) => setInlinePref({ toast: v })} />
                  </Setting>
                  <Setting
                    icon="arrow"
                    title="Tự đăng nhập sau khi điền"
                    info="Chọn một tài khoản trong gợi ý là KaiPass điền, bấm nút đăng nhập, rồi tự điền tiếp mật khẩu và mã OTP ở các bước sau. Mỗi bước chỉ làm một lần."
                  >
                    <Switch label="Tự đăng nhập sau khi điền" checked={inline.autoSubmit} onChange={(v) => setInlinePref({ autoSubmit: v })} />
                  </Setting>
                  <Setting icon="dice" title="Gợi ý mật khẩu mạnh" info="Ở ô tạo mật khẩu mới (đăng ký, đổi mật khẩu), KaiPass đề nghị một mật khẩu mạnh và hỏi lưu luôn.">
                    <Switch label="Gợi ý mật khẩu mạnh" checked={inline.generator} onChange={(v) => setInlinePref({ generator: v })} />
                  </Setting>
                  <Setting icon="download" title="Hỏi lưu đăng nhập" info="Sau khi bạn đăng nhập hoặc đổi mật khẩu trên một trang, KaiPass hỏi lưu hoặc cập nhật vào vault.">
                    <Switch label="Hỏi lưu đăng nhập" checked={inline.save} onChange={(v) => setInlinePref({ save: v })} />
                  </Setting>
                  <SiteRulesList />
                  <ManualFillSetting />
                  <AliasSetting />
                  <Setting
                    icon="finger"
                    title="Passkey"
                    info="Khi trang web đề nghị tạo passkey, KaiPass hỏi lưu vào vault; lần sau KaiPass đưa passkey đó ra để đăng nhập. Passkey đồng bộ cùng vault. Tắt đi thì trình duyệt và hệ điều hành xử lý passkey như cũ."
                  >
                    <Switch label="Passkey" checked={inline.passkeys} onChange={(v) => setInlinePref({ passkeys: v })} />
                  </Setting>
                  <Setting
                    icon="login"
                    title="Chrome hỏi lưu mật khẩu"
                    info="Tắt để chỉ KaiPass hỏi lưu. Danh sách mật khẩu Chrome đã lưu vẫn hiện dưới ô nhập: extension không ẩn được nó. Muốn hết hẳn, xoá các mật khẩu đó trong trình quản lý mật khẩu của Chrome."
                    sub={chromeSaves === false ? 'Đã tắt, chỉ KaiPass hỏi' : 'Đang bật'}
                  >
                    <Switch
                      label="Chrome hỏi lưu mật khẩu"
                      checked={chromeSaves !== false}
                      disabled={chromeSaves === undefined || busy === 'chrome'}
                      onChange={(v) => void setChromeSaving(v)}
                    />
                  </Setting>
                  <Setting icon="key" title="Mật khẩu đã lưu trong Chrome" info="Mở trang mật khẩu của Chrome để xoá những mật khẩu đã có trong KaiPass, cho danh sách của Chrome thôi hiện dưới ô nhập. Lưu ý: mật khẩu đồng bộ với tài khoản Google sẽ bị xoá ở mọi máy.">
                    <IconButton
                      icon="external"
                      label="Mở trang mật khẩu của Chrome"
                      onClick={() => void chrome.tabs.create({ url: 'chrome://password-manager/passwords' })}
                    />
                  </Setting>
                </div>
              )}

              {tab === 'ai' && (
                <AiSettings
                  apiKey={vault.getSetting('anthropicKey')}
                  model={vault.getSetting('aiModel') || 'claude-opus-5-5'}
                  token={vault.getSetting('claudeCodeToken')}
                  onSave={async (k, v) => {
                    vault.setSetting(k, v);
                    await session.commit();
                  }}
                />
              )}

              {tab === 'look' && <LookSettings session={session} onOpenAi={() => setTab('ai')} />}

              {tab === 'device' && (
                <div className="group">
                  <Setting
                    icon={meta.mode === 'drive' ? 'cloud' : 'device'}
                    on={meta.mode === 'drive'}
                    title="Vault trên thiết bị này"
                    sub={
                      meta.mode === 'drive'
                        ? 'Bản sao đã mã hoá của vault trên Google Drive, dùng được khi mất mạng'
                        : 'Chỉ lưu trên thiết bị này, đã mã hoá, không đồng bộ'
                    }
                  />
                </div>
              )}
              {tab === 'device' && isDesktop && <QuickKeySetting />}
              {tab === 'device' && isDesktop && <DesktopAbout />}
              {tab === 'device' && (
                <WipeSection
                  mode={meta.mode}
                  onWiped={() => {
                    session.close();
                    window.location.reload();
                  }}
                />
              )}
            </div>
          </div>
        </div>
      </div>

      {kdbxFile && (
        <PasswordPrompt
          title={`Nhập từ ${kdbxFile.name}`}
          icon="upload"
          action="Nhập"
          label="Master password của file này"
          onClose={() => setKdbxFile(null)}
          check={async (pw) => {
            const result = await vault.importFrom(await kdbxFile.arrayBuffer(), pw);
            if (result.items > 0) await session.commit();
            setMerged(result);
            setKdbxFile(null);
          }}
        />
      )}
      {prompt === 'bio' && (
        <PasswordPrompt
          title="Bật vân tay / mật khẩu máy"
          icon="finger"
          action="Bật"
          onClose={() => setPrompt(null)}
          check={async (pw) => {
            await enrollBio(await checked(pw));
            setBio(true);
            setPrompt(null);
            toast('Đã bật mở khoá bằng vân tay / mật khẩu máy');
          }}
        />
      )}
      {prompt === 'recovery' && (
        <PasswordPrompt
          title={hasRecovery ? 'Tạo khoá khôi phục mới' : 'Tạo khoá khôi phục'}
          icon="key"
          action="Tạo khoá"
          onClose={() => setPrompt(null)}
          check={async (pw) => {
            if (hasRecovery && !window.confirm('Khoá cũ sẽ không dùng được nữa. Tiếp tục?')) return;
            const key = await setUpRecovery(await checked(pw), session.drive);
            setNewKey(key);
            // Saved straight away, so nobody has to copy 30 characters by hand.
            await saveKit(key);
            setKeptKey(false);
            setHasRecovery(true);
            setPrompt(null);
          }}
        />
      )}
    </div>
  );
}

interface QuickKey {
  accelerator: string;
  on: boolean;
  registered: boolean;
}

/** Desktop app: the shortcut that brings up the quick search from any app. */
function QuickKeySetting() {
  const [key, setKey] = useState<QuickKey | null>(null);
  useEffect(() => {
    void desktop<QuickKey>('quickKey').then(setKey, () => {});
  }, []);
  if (!key) return null;
  return (
    <div className="group">
      <Setting
        icon="search"
        on={key.on && key.registered}
        title="Tìm nhanh từ mọi ứng dụng"
        info="Đang ở ứng dụng nào cũng bấm được: gõ vài chữ, Enter là chép mật khẩu (Shift+Enter tên đăng nhập, Ctrl+Enter mã OTP) rồi KaiPass tự ẩn để bạn dán. Đang khoá thì mở khoá trước."
        sub={!key.on ? 'Đang tắt' : key.registered ? `Phím tắt: ${key.accelerator}` : `${key.accelerator} đang bị ứng dụng khác dùng`}
      >
        <Switch label="Tìm nhanh từ mọi ứng dụng" checked={key.on} onChange={(on) => void desktop<QuickKey>('setQuickKey', { on }).then(setKey)} />
      </Setting>
    </div>
  );
}

const PLATFORM_NAME: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

/** Desktop app: which build this is, and whether it stays signed in to Google. */
function DesktopAbout() {
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  useEffect(() => {
    void desktopInfo().then(setInfo, () => {});
  }, []);
  if (!info) return null;
  return (
    <p className="muted small">
      KaiPass cho {PLATFORM_NAME[info.platform] ?? info.platform} {info.version}
      {info.google.signedIn && ' · đang giữ đăng nhập Google trên máy này'}
    </p>
  );
}

const AI_MODEL_OPTIONS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 · chính xác nhất' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 · nhanh, rẻ hơn' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 · rẻ nhất' },
];

type AiSettingKey = 'anthropicKey' | 'aiModel' | 'claudeCodeToken';

type Os = 'mac' | 'win' | 'linux';
const osOf = (): Os => (/Windows|Win32|Win64/i.test(navigator.userAgent) ? 'win' : /Mac/i.test(navigator.userAgent) ? 'mac' : 'linux');
const INSTALL: Record<Os, string> = {
  mac: 'curl -fsSL https://claude.ai/install.sh | bash',
  linux: 'curl -fsSL https://claude.ai/install.sh | bash',
  win: 'irm https://claude.ai/install.ps1 | iex',
};
const TERMINAL: Record<Os, string> = {
  mac: 'Bấm ⌘+Space, gõ "Terminal" rồi Enter.',
  win: 'Bấm phím Windows, gõ "PowerShell" rồi Enter.',
  linux: 'Bấm Ctrl+Alt+T (hoặc mở ứng dụng Terminal).',
};
const COPY_KEYS: Record<Os, string> = {
  mac: '⌘+C',
  win: 'chuột phải hoặc Ctrl+C',
  linux: 'Ctrl+Shift+C',
};

function Cmd({ text }: { text: string }) {
  return (
    <div className="cmd">
      <code className="mono">{text}</code>
      <CopyBtn value={text} what="lệnh" />
    </div>
  );
}

/** Step by step: getting a token from `claude setup-token`. */
function SetupTokenGuide({ installed }: { installed: boolean }) {
  const [os, setOs] = useState<Os>(osOf);
  return (
    <div className="guide" data-testid="setup-token-guide">
      <div className="guide-head">
        <strong>Lấy token</strong>
        <select aria-label="Hệ điều hành" value={os} onChange={(e) => setOs(e.target.value as Os)}>
          <option value="mac">macOS</option>
          <option value="win">Windows</option>
          <option value="linux">Linux</option>
        </select>
      </div>
      <ol>
        <li>
          Mở {os === 'win' ? 'PowerShell' : 'Terminal'}. <span className="muted">{TERMINAL[os]}</span>
        </li>
        <li>
          {installed ? 'Nếu máy chưa có Claude Code, cài bằng lệnh này (bỏ qua nếu đã cài):' : 'Máy này chưa có Claude Code. Cài bằng lệnh này:'}
          <Cmd text={INSTALL[os]} />
          <span className="muted small">Cài xong thì đóng {os === 'win' ? 'PowerShell' : 'Terminal'} và mở lại.</span>
        </li>
        <li>
          Chạy:
          <Cmd text="claude setup-token" />
          <span className="muted small">
            Trình duyệt mở trang của Claude: đăng nhập tài khoản Claude Pro hoặc Max rồi bấm cho phép (Authorize). Nếu trình duyệt không tự mở, copy đường link Terminal in ra và mở bằng tay.
          </span>
        </li>
        <li>
          Quay lại {os === 'win' ? 'PowerShell' : 'Terminal'}: có một dòng dài bắt đầu bằng <code className="mono">sk-ant-oat01-</code>. Bôi đen toàn bộ rồi copy ({COPY_KEYS[os]}).{' '}
          <span className="muted small">Token dài nên có thể bị xuống dòng: cứ copy cả, KaiPass tự ghép lại.</span>
        </li>
        <li>Dán vào ô dưới đây, bấm <b>Kiểm tra và lưu</b>.</li>
      </ol>
      <p className="muted small">Token như mật khẩu tài khoản Claude: đừng gửi cho ai. Hết hạn hoặc bị thu hồi thì chạy lại lệnh ở bước 3.</p>
    </div>
  );
}

function notInstalled(): string {
  const os = osOf();
  return os === 'win'
    ? 'Chưa thấy Claude Code (claude.exe) trên máy này. Cài bằng lệnh ở bước 2 trong PowerShell (bộ cài chính thức; bản cài bằng npm không dùng được), rồi đóng và mở lại KaiPass Desktop.'
    : `Chưa thấy lệnh "claude" trên máy này. Cài bằng lệnh ở bước 2, rồi ${os === 'mac' ? 'thoát hẳn KaiPass Desktop (⌘+Q)' : 'đóng'} và mở lại KaiPass Desktop.`;
}

function ClaudeCodeSettings({ token, onSave }: { token: string; onSave: (key: AiSettingKey, value: string) => Promise<void> }) {
  const toast = useToast();
  const [status, setStatus] = useState<ClaudeCodeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  /** `ask`: may show the browser's permission prompt (only from a click). */
  const check = async (t: string, ask: boolean, verify = false): Promise<ClaudeCodeStatus | null> => {
    setBusy(true);
    setError('');
    try {
      if (ask && !(await allowClaudeCode())) throw new Error('Cần cho phép thì extension mới gọi được Claude Code trên máy này');
      const s = await claudeCodeStatus(t, verify);
      setStatus(s);
      if (s.error) setError(s.error);
      else if (!s.installed) setError(notInstalled());
      return s;
    } catch (e) {
      setStatus(null);
      setError(errorText(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void check(token, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const saveToken = async () => {
    setError('');
    // A long token wraps in the Terminal and is often copied with the line breaks.
    const t = draft.replace(/\s+/g, '');
    if (!t.includes('sk-ant-')) {
      // Most often: the code the browser shows after "Authorize", which belongs in the Terminal.
      setError(
        'Đây chưa phải token. Mã hiện trên trang của Claude sau khi bấm Authorize phải dán vào Terminal (chỗ lệnh "claude setup-token" đang chờ) rồi Enter. Terminal sẽ in ra token bắt đầu bằng sk-ant-oat01-: copy dòng đó dán vào đây.',
      );
      return;
    }
    if (!/^sk-ant-[A-Za-z0-9_-]{8,}$/.test(t)) {
      setError('Token không đúng dạng: chỉ copy phần bắt đầu bằng sk-ant-oat01- cho tới hết token, không lấy chữ xung quanh.');
      return;
    }
    const s = await check(t, true, true);
    if (!s?.installed) return; // check() has said why
    if (!s.loggedIn) {
      setError(`Claude Code không nhận token này. Chạy lại "claude setup-token" rồi dán token mới.${s.error ? ` (${s.error})` : ''}`);
      return;
    }
    await onSave('claudeCodeToken', t);
    setDraft('');
    setEditing(false);
    toast('Đã lưu token Claude Code');
  };

  const sub = busy
    ? 'Đang kiểm tra…'
    : !status
      ? 'Chưa kiểm tra'
      : !status.installed
        ? 'Chưa thấy Claude Code trên máy này'
        : `Claude Code ${status.version} · ${status.loggedIn ? 'đã đăng nhập' : 'chưa đăng nhập'}`;

  return (
    <>
      <Setting
        icon="device"
        on={!!status?.loggedIn}
        title="Claude Code trên máy này"
        info="KaiPass chạy lệnh claude trên máy này với tài khoản Claude Code của bạn, không cần API key. Claude Code chạy ở chế độ an toàn: không công cụ, không đọc file, không chạy lệnh, không lưu phiên. Extension đi qua KaiPass Desktop, nên máy cần cài và mở KaiPass Desktop ít nhất một lần."
        sub={sub}
      >
        <button type="button" disabled={busy} onClick={() => void check(token, true, !!token)}>
          Kiểm tra
        </button>
      </Setting>
      {error && !editing && (
        <div className="setting-panel">
          <p className="error" role="alert">
            <Icon name="alert" />
            <span>{error}</span>
          </p>
        </div>
      )}
      <Setting
        icon="key"
        on={!!token}
        title="Token Claude Code"
        info='Không bắt buộc. Dùng khi máy này chưa đăng nhập Claude Code: chạy "claude setup-token" trong Terminal rồi dán token vào đây. Token nằm trong vault (đã mã hoá, đồng bộ cùng vault) và chỉ được đưa cho lệnh claude trên máy. KaiPass không tự gọi API bằng token này.'
        sub={token ? `${token.slice(0, 14)}…${token.slice(-4)}` : 'Không dùng: theo đăng nhập sẵn của Claude Code'}
      >
        {!editing &&
          (token ? (
            <>
              <IconButton icon="trash" tone="danger" label="Xoá token Claude Code" onClick={() => void onSave('claudeCodeToken', '')} />
              <button type="button" onClick={() => setEditing(true)}>
                Đổi
              </button>
            </>
          ) : (
            <button type="button" onClick={() => setEditing(true)}>
              Thêm
            </button>
          ))}
      </Setting>
      {editing && (
        <div className="setting-panel">
          <SetupTokenGuide installed={status?.installed !== false} />
          <SecretInput label="Token Claude Code" hideLabel placeholder="sk-ant-oat01-…" value={draft} onChange={setDraft} mono autoFocus />
          <div className="buttons">
            <button type="button" className="primary" disabled={busy || !draft.trim()} onClick={() => void saveToken()}>
              {busy ? 'Đang kiểm tra…' : 'Kiểm tra và lưu'}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setError('');
              }}
            >
              Huỷ
            </button>
          </div>
          {busy && (
            <p className="muted small" role="status">
              Đang chạy thử Claude Code với token này, có thể mất tới một phút…
            </p>
          )}
          {error && (
            <p className="error" role="alert">
              <Icon name="alert" />
              <span>{error}</span>
            </p>
          )}
        </div>
      )}
    </>
  );
}

function AiSettings({
  apiKey,
  model,
  token,
  onSave,
}: {
  apiKey: string;
  model: string;
  token: string;
  onSave: (key: AiSettingKey, value: string) => Promise<void>;
}) {
  const toast = useToast();
  const [backend, setBackend] = useState<AiBackend>(() => (claudeCodeHere ? aiBackend() : 'api'));
  const [editing, setEditing] = useState(!apiKey);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const { checkKey } = await import('../lib/ai');
      await checkKey(key.trim());
      await onSave('anthropicKey', key.trim());
      setKey('');
      setEditing(false);
      toast('Đã lưu Claude API key');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const choose = (b: AiBackend) => {
    // Saved first: in the extension popup Chrome's permission prompt can close the popup.
    setAiBackend(b);
    setBackend(b);
    // Asked here, while the choice is still a click. If it is refused, "Kiểm tra" asks again.
    if (b === 'claude-code') void allowClaudeCode().catch(() => false);
  };

  return (
    <>
      <div className="group">
        {claudeCodeHere && (
          <Setting
            icon="sparkle"
            title="Chạy bằng"
            info="Claude API key: KaiPass gọi thẳng Anthropic API, trả tiền theo lượt dùng. Claude Code: KaiPass chạy lệnh claude trên máy này bằng tài khoản Claude Code (Pro/Max) của bạn. Chọn riêng cho từng máy."
          >
            <select aria-label="Chạy Claude bằng" value={backend} style={{ width: 'auto' }} onChange={(e) => choose(e.target.value as AiBackend)}>
              <option value="api">Claude API key</option>
              <option value="claude-code">Claude Code trên máy này</option>
            </select>
          </Setting>
        )}
        {backend === 'claude-code' ? (
          <ClaudeCodeSettings token={token} onSave={onSave} />
        ) : (
          <>
            <Setting
              icon="key"
              on={!!apiKey}
              title="Claude API key"
              info="Dùng cho Dán tin nhắn và Tìm logo. Key được lưu trong vault (đã mã hoá) và đồng bộ cùng vault. Lấy key ở console.anthropic.com → API Keys."
              sub={apiKey ? `${apiKey.slice(0, 10)}…${apiKey.slice(-4)}` : 'Chưa có'}
            >
              {apiKey && !editing && (
                <>
                  <IconButton
                    icon="trash"
                    tone="danger"
                    label="Xoá API key"
                    onClick={() => void onSave('anthropicKey', '').then(() => setEditing(true))}
                  />
                  <button type="button" onClick={() => setEditing(true)}>
                    Đổi
                  </button>
                </>
              )}
            </Setting>
            {editing && (
              <div className="setting-panel">
                <SecretInput label="API key" hideLabel placeholder="sk-ant-…" value={key} onChange={setKey} mono autoFocus={!apiKey} />
                {error && (
                  <p className="error" role="alert">
                    <Icon name="alert" />
                    <span>{error}</span>
                  </p>
                )}
                <button type="button" className="primary" disabled={busy || !key.trim()} onClick={() => void save()}>
                  {busy ? 'Đang kiểm tra…' : 'Kiểm tra và lưu'}
                </button>
              </div>
            )}
          </>
        )}
        <Setting icon="sparkle" title="Mô hình" info="Opus chính xác nhất. Sonnet và Haiku rẻ hơn, thường đủ cho việc tách tin nhắn.">
          <select
            aria-label="Mô hình Claude"
            value={model}
            style={{ width: 'auto' }}
            onChange={(e) => void onSave('aiModel', e.target.value)}
          >
            {AI_MODEL_OPTIONS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </Setting>
      </div>
      <p className="note">
        <Icon name="shield" />
        <span>
          {backend === 'claude-code'
            ? 'Chỉ nội dung bạn dán vào hộp "Dán tin nhắn" (và tên các mục khi tìm logo) được đưa cho Claude Code trên máy này, và chỉ khi bạn bấm nút. Vault không bao giờ được gửi đi.'
            : 'Chỉ nội dung bạn dán vào hộp "Dán tin nhắn" được gửi tới Anthropic, và chỉ khi bạn bấm nút. Vault không bao giờ được gửi đi.'}
        </span>
      </p>
    </>
  );
}
