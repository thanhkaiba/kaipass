/**
 * Extension only: what KaiPass does on one particular site (the icon in login boxes, the suggestion
 * card, signing in by itself, the password generator, offering to save). Everything starts on
 * and follows the global settings; turning something off here only affects that site.
 */
import { useEffect, useState } from 'react';
import { ALIAS_KEY, emailAlias, NEVER_SAVE_KEY, SITE_RULE_LABEL, SITE_RULES_KEY, type SiteRule, type SiteRules } from '../ext/match';
import { IconButton, Modal, TextInput } from './bits';
import { Setting, Switch } from './Settings';

type Key = keyof SiteRule | 'save';
const KEYS: Key[] = ['icon', 'toast', 'autoSubmit', 'generator', 'save'];

interface Stored {
  rules: SiteRules;
  never: string[];
}

async function load(): Promise<Stored> {
  const got = await chrome.storage.local.get([SITE_RULES_KEY, NEVER_SAVE_KEY]);
  return { rules: (got[SITE_RULES_KEY] ?? {}) as SiteRules, never: (got[NEVER_SAVE_KEY] ?? []) as string[] };
}

async function setOff(host: string, key: Key, off: boolean): Promise<Stored> {
  const { rules, never } = await load();
  if (key === 'save') {
    const next = off ? [...new Set([...never, host])] : never.filter((h) => h !== host);
    await chrome.storage.local.set({ [NEVER_SAVE_KEY]: next });
    return { rules, never: next };
  }
  const rule: SiteRule = { ...(rules[host] ?? {}) };
  if (off) rule[key] = false;
  else delete rule[key];
  const next = { ...rules };
  if (Object.keys(rule).length) next[host] = rule;
  else delete next[host];
  await chrome.storage.local.set({ [SITE_RULES_KEY]: next });
  return { rules: next, never };
}

async function clear(host: string): Promise<Stored> {
  const { rules, never } = await load();
  const next = { ...rules };
  delete next[host];
  const nextNever = never.filter((h) => h !== host);
  await chrome.storage.local.set({ [SITE_RULES_KEY]: next, [NEVER_SAVE_KEY]: nextNever });
  return { rules: next, never: nextNever };
}

const isOff = (s: Stored, host: string, key: Key) => (key === 'save' ? s.never.includes(host) : s.rules[host]?.[key] === false);

function useStored(): [Stored | undefined, (s: Stored) => void] {
  const [stored, setStored] = useState<Stored>();
  useEffect(() => {
    void load().then(setStored);
  }, []);
  return [stored, setStored];
}

/** The switches for one site. */
export function SiteRulesDialog({ host, onClose }: { host: string; onClose: () => void }) {
  const [stored, setStored] = useStored();
  return (
    <Modal title={`Trên ${host}`} icon="settings" onClose={onClose}>
      <p className="muted small">Chỉ áp dụng cho trang này. Cài đặt chung ở Cài đặt → Trên trang web.</p>
      <div className="group">
        {KEYS.map((k) => (
          <Setting key={k} icon={k === 'save' ? 'download' : k === 'generator' ? 'dice' : k === 'autoSubmit' ? 'arrow' : k === 'toast' ? 'sparkle' : 'key'} title={SITE_RULE_LABEL[k]}>
            <Switch
              label={`${SITE_RULE_LABEL[k]} trên ${host}`}
              checked={!!stored && !isOff(stored, host, k)}
              disabled={!stored}
              onChange={(v) => void setOff(host, k, !v).then(setStored)}
            />
          </Setting>
        ))}
      </div>
    </Modal>
  );
}

/** Every site with something turned off, for Settings. */
export function SiteRulesList() {
  const [stored, setStored] = useStored();
  const [editing, setEditing] = useState<string | null>(null);
  if (!stored) return null;
  const hosts = [...new Set([...Object.keys(stored.rules), ...stored.never])].sort();
  return (
    <>
      <Setting
        icon="settings"
        title="Cài đặt riêng cho từng trang"
        info='Tắt biểu tượng, thẻ gợi ý, tự đăng nhập, gợi ý mật khẩu mạnh hoặc hỏi lưu cho riêng một trang. Mở KaiPass trên trang đó rồi bấm "Cài đặt cho trang này".'
        sub={hosts.length ? `${hosts.length} trang` : 'Chưa có trang nào'}
      />
      {hosts.length > 0 && (
        <div className="setting-panel">
          <ul className="site-rules" data-testid="site-rules">
            {hosts.map((h) => (
              <li key={h}>
                <button type="button" className="link" onClick={() => setEditing(h)}>
                  {h}
                </button>
                <span className="muted small grow">
                  Tắt: {KEYS.filter((k) => isOff(stored, h, k)).map((k) => SITE_RULE_LABEL[k].toLowerCase()).join(', ')}
                </span>
                <IconButton icon="trash" label={`Bỏ cài đặt riêng của ${h}`} onClick={() => void clear(h).then(setStored)} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {editing && (
        <SiteRulesDialog
          host={editing}
          onClose={() => {
            setEditing(null);
            void load().then(setStored);
          }}
        />
      )}
    </>
  );
}

/** The mailbox site-only email addresses are made from (theo@gmail.com → theo+shopee@gmail.com). */
export function AliasSetting() {
  const [base, setBase] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    void chrome.storage.local.get([ALIAS_KEY, 'kaipass.gaccount']).then((got) => {
      setBase((got[ALIAS_KEY] as string | undefined) ?? '');
      setDraft((got[ALIAS_KEY] as string | undefined) || ((got['kaipass.gaccount'] as string | undefined) ?? ''));
    });
  }, []);
  if (base === null) return null;
  const save = async (value: string) => {
    await chrome.storage.local.set({ [ALIAS_KEY]: value });
    setBase(value);
    setEditing(false);
  };
  const valid = !!emailAlias(draft, 'example.com');
  return (
    <>
      <Setting
        icon="identity"
        on={!!base}
        title="Email riêng cho từng trang"
        info="Ở ô email của trang đăng ký, KaiPass đề nghị một địa chỉ chỉ trang đó có, ví dụ ten+shopee@gmail.com. Thư vẫn về hộp thư của bạn (Gmail, Outlook, iCloud, Proton, Fastmail đều nhận dạng +). Khi bị spam hay rò rỉ, bạn biết ngay trang nào làm lộ."
        sub={base ? `Từ ${base} · ví dụ ${emailAlias(base, 'shopee.vn')}` : 'Đang tắt'}
      >
        {base ? (
          <>
            <IconButton icon="trash" label="Tắt email riêng" onClick={() => void save('')} />
            <button type="button" onClick={() => setEditing(true)}>
              Đổi
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setEditing(true)}>
            Bật
          </button>
        )}
      </Setting>
      {editing && (
        <div className="setting-panel">
          <TextInput label="Hộp thư của bạn" value={draft} onChange={setDraft} placeholder="ten@gmail.com" />
          {draft && valid && <p className="muted small">Trên shopee.vn sẽ là {emailAlias(draft, 'shopee.vn')}</p>}
          <div className="buttons">
            <button type="button" className="primary" disabled={!valid} onClick={() => void save(draft.trim())}>
              Lưu
            </button>
            <button type="button" onClick={() => setEditing(false)}>
              Huỷ
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** Where the "fill this box" shortcut is set, and what it is now. */
export function ManualFillSetting() {
  const [key, setKey] = useState<string>();
  useEffect(() => {
    void chrome.commands.getAll().then((all) => setKey(all.find((c) => c.name === 'manual-fill')?.shortcut || ''));
  }, []);
  return (
    <Setting
      icon="key"
      title="Điền ô bất kỳ"
      info='Khi KaiPass không tự nhận ra ô đăng nhập: bấm chuột phải vào ô → "Điền bằng KaiPass", hoặc đứng trong ô rồi bấm phím tắt. Chọn tài khoản là KaiPass điền tên đăng nhập vào ô đó (và mật khẩu vào ô mật khẩu kế tiếp), hoặc mật khẩu nếu đó là ô mật khẩu.'
      sub={key === undefined ? '' : key ? `Phím tắt: ${key}` : 'Chưa có phím tắt'}
    >
      <button type="button" onClick={() => void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })}>
        Đổi phím tắt
      </button>
    </Setting>
  );
}
