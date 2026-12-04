import { PROVIDERS } from '../lib/sso';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { currentTab, fillTab, loadView, showSsoOnTab, matchesPage, openInTab, pageScore, saveView, touch, type PageTab } from '../ext/browser';
import { native } from '../lib/android';
import { isAndroid, isExtension, isPopup } from '../lib/platform';
import { AndroidSave } from './AndroidSave';
import { autoLockMinutes } from '../lib/prefs';
import { bumpUsage, lastTouched, readUsage, type Usage } from '../lib/usage';
import type { Session, SyncStatus } from '../lib/session';
import type { Item, ItemDraft, ItemType } from '../lib/vault';
import { Avatar, Brand, copyText, errorText, Generator, Icon, IconButton, Modal, useNarrow, useToast } from './bits';
import { ItemEditor } from './ItemEditor';
import { ItemView } from './ItemView';
import { HealthDialog } from './Health';
import { QuickSearch, useQuickShortcut } from './QuickSearch';
import { SiteRulesDialog } from './SiteRules';
import { pushRecovery } from '../lib/recovery';
import { pushEmergency } from '../lib/emergency';
import { cleanupExpiredShares, sharedToDraft, takeIncoming } from '../lib/share';
import type { OtpAccount } from '../lib/qr';
import { AiPasteDialog } from './AiPaste';
import { QrScanDialog } from './QrScan';
import { Settings, type Tab as SettingsTab } from './Settings';
import { setLogoOverrides } from './brands';
import { LOGO_SETTING, parseOverrides } from '../lib/brandMatch';
import { ImportShareDialog } from './Share';
import { blankDraft, TYPE_LABEL, TYPES } from './types';

type Filter =
  | { k: 'all' }
  | { k: 'fav' }
  | { k: 'type'; type: ItemType }
  | { k: 'folder'; id: string }
  | { k: 'trash' };

const SYNC_LABEL: Record<SyncStatus, string> = {
  local: 'Chỉ trên máy này',
  synced: 'Đã đồng bộ',
  syncing: 'Đang đồng bộ…',
  pending: 'Chờ đồng bộ',
  auth: 'Cần đăng nhập Google',
  offline: 'Ngoại tuyến',
  error: 'Lỗi đồng bộ',
};

const SYNC_TIP: Record<SyncStatus, string> = {
  local: 'Vault chỉ lưu trên thiết bị này. Chuyển lên Google Drive trong Cài đặt.',
  synced: 'Đã đồng bộ với Google Drive. Bấm để đồng bộ lại.',
  syncing: 'Đang đồng bộ với Google Drive',
  pending: 'Có thay đổi chưa lên Drive. Bấm để đồng bộ ngay.',
  auth: 'Phiên Google đã hết. Bấm để đăng nhập lại.',
  offline: 'Không kết nối được. Thay đổi sẽ lên Drive khi có mạng.',
  error: 'Lỗi đồng bộ. Bấm để thử lại.',
};

function matches(item: Item, filter: Filter): boolean {
  if (filter.k === 'trash') return item.trashed;
  if (item.trashed) return false;
  switch (filter.k) {
    case 'fav':
      return item.favorite;
    case 'type':
      return item.type === filter.type;
    case 'folder':
      return item.folderId === filter.id;
    default:
      return true;
  }
}

function subtitle(item: Item): string {
  if (item.signInWith) return `${PROVIDERS[item.signInWith].label}${item.username ? ` · ${item.username}` : ''}`;
  if (item.username) return item.username;
  const shown = item.fields.find((f) => !f.secret && f.value);
  if (shown) return shown.value;
  if (item.url) return item.url.replace(/^https?:\/\//, '');
  return TYPE_LABEL[item.type];
}

type Order = 'name' | 'used' | 'recent';
const ORDER_KEY = 'kaipass.order';
const ORDER_LABEL: Record<Order, string> = { name: 'Tên A→Z', used: 'Hay dùng', recent: 'Mới sửa' };

export function Main({
  session,
  onLock,
  onReplace,
}: {
  session: Session;
  onLock: (s: Session) => void;
  onReplace: (s: Session) => void;
}) {
  const toast = useToast();
  const vault = session.vault;
  const [tick, setTick] = useState(0);
  const [filter, setFilter] = useState<Filter>({ k: 'all' });
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState<ItemDraft | null>(null);
  const [pane, setPane] = useState<'nav' | 'list' | 'detail'>('list');
  /** `true` opens Settings without a section in mind (a phone then lists the sections). */
  const [settings, setSettings] = useState<boolean | SettingsTab>(false);
  const [generating, setGenerating] = useState(false);
  // "Để sau" on the signed-out bar: quiet until Google is signed out again.
  const [skipAuth, setSkipAuth] = useState(false);
  const authNeeded = session.status === 'auth';
  useEffect(() => {
    if (!authNeeded) setSkipAuth(false);
  }, [authNeeded]);
  const narrow = useNarrow();
  const [adding, setAdding] = useState(false);
  const [tab, setTab] = useState<PageTab | undefined>();
  const [importing, setImporting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [siteRules, setSiteRules] = useState(false);
  const [quick, setQuick] = useState(false);
  useQuickShortcut(() => setQuick(true));

  // An item someone shared, brought over from the link page ("Lưu vào KaiPass").
  useEffect(() => {
    const incoming = takeIncoming();
    if (incoming) {
      setDraft(sharedToDraft(incoming));
      setPane('detail');
    }
    if (session.drive) {
      void cleanupExpiredShares(session.drive).catch(() => {});
      void pushRecovery(session.drive).catch(() => {});
      void pushEmergency(session.drive).catch(() => {});
    }
  }, [session]);

  useEffect(() => session.subscribe(() => setTick((t) => t + 1)), [session]);
  // Logos the user accepted per item live in the vault and follow its syncs.
  useEffect(() => setLogoOverrides(parseOverrides(vault.getSetting(LOGO_SETTING))), [vault, tick]);
  useEffect(() => () => setLogoOverrides({}), []);

  // In the extension popup: find out which page we were opened on, and pick up where the popup
  // was left (Chrome closes it whenever the user clicks elsewhere).
  const [ready, setReady] = useState(!isPopup);
  const typing = useRef<ItemDraft | null>(null);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const t = await currentTab().catch(() => undefined);
      if (!alive) return;
      setTab(t);
      const view = await loadView(t?.id).catch(() => undefined);
      if (!alive) return;
      if (view) {
        const exists = (id: string | null | undefined) => !!id && !!vault.item(id);
        if (view.draft && (!view.draft.id || exists(view.draft.id))) {
          // An edit that was not saved: straight back into it, with what was typed.
          setDraft((cur) => cur ?? view.draft);
          setSelected(view.draft.id ?? null);
          setPane('detail');
          toast('Đã mở lại phần đang sửa dở');
        } else if (!view.draft) {
          setFilter(view.filter as Filter);
          if (exists(view.selected)) {
            setSelected(view.selected);
            setPane(view.pane);
          } else if (view.pane !== 'detail') {
            setPane(view.pane);
          }
        }
      }
      setReady(true);
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const remember = (edit: ItemDraft | null = typing.current) => {
    if (ready) void saveView({ at: Date.now(), tabId: tab?.id, selected, pane, filter, draft: draft ? (edit ?? draft) : null });
  };
  useEffect(() => {
    if (!draft) typing.current = null;
    remember();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, selected, pane, filter, draft, tab]);

  // Sync when the app comes back to the foreground or the network returns.
  useEffect(() => {
    const kick = () => document.visibilityState === 'visible' && void session.sync();
    document.addEventListener('visibilitychange', kick);
    window.addEventListener('online', kick);
    return () => {
      document.removeEventListener('visibilitychange', kick);
      window.removeEventListener('online', kick);
    };
  }, [session]);

  // Lock after a period without any input.
  useEffect(() => {
    const minutes = autoLockMinutes();
    if (!minutes) return;
    let timer = setTimeout(() => onLock(session), minutes * 60_000);
    let touched = 0;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => onLock(session), minutes * 60_000);
      // The extension popup does not live long enough to run that timer, so it also keeps a deadline.
      if ((isExtension || isAndroid) && Date.now() - touched > 10_000) {
        touched = Date.now();
        if (isAndroid) void native('touch').catch(() => {});
        else void touch(minutes);
      }
    };
    reset();
    window.addEventListener('pointerdown', reset);
    window.addEventListener('keydown', reset);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', reset);
      window.removeEventListener('keydown', reset);
    };
  }, [session, onLock, settings]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const items = useMemo(() => vault.items(), [vault, tick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const folders = useMemo(() => vault.folders(), [vault, tick]);

  // Which items are used on this device, for "most used" order and for putting the usual login first.
  const [usage, setUsage] = useState<Usage>({});
  useEffect(() => {
    void readUsage().then(setUsage);
  }, []);
  const used = (id: string) => void bumpUsage(id).then(readUsage).then(setUsage);
  const [order, setOrder] = useState<Order>(() => {
    const saved = localStorage.getItem(ORDER_KEY) as Order | null;
    return saved && saved in ORDER_LABEL ? saved : 'name';
  });

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const byName = (a: Item, b: Item) => a.title.localeCompare(b.title, 'vi');
    const compare =
      order === 'used'
        ? (a: Item, b: Item) => (usage[b.id]?.n ?? 0) - (usage[a.id]?.n ?? 0) || (usage[b.id]?.t ?? 0) - (usage[a.id]?.t ?? 0) || byName(a, b)
        : order === 'recent'
          ? (a: Item, b: Item) => b.modified - a.modified || byName(a, b)
          : byName;
    return items
      .filter((i) => matches(i, filter))
      .filter(
        (i) =>
          !q ||
          [i.title, i.username, i.url, i.notes, i.folderName, ...i.tags, ...i.fields.filter((f) => !f.secret).map((f) => f.value)]
            .join('\n')
            .toLowerCase()
            .includes(q),
      )
      .sort(compare);
  }, [items, filter, query, order, usage]);

  const current = selected ? items.find((i) => i.id === selected) : undefined;
  const count = (f: Filter) => items.filter((i) => matches(i, f)).length;

  const change = useCallback(
    async (fn: () => void | Promise<void>) => {
      try {
        await fn();
        await session.commit();
      } catch (e) {
        toast(errorText(e));
      }
    },
    [session, toast],
  );

  const pick = (f: Filter) => {
    setFilter(f);
    setPane('list');
  };

  const startNew = (type: ItemType) => {
    setAdding(false);
    setDraft(blankDraft(type, filter.k === 'folder' ? filter.id : ''));
    setPane('detail');
  };

  /** Adds every account of a Google Authenticator export as a login with its OTP. */
  const importMany = (accounts: OtpAccount[]) =>
    change(() => {
      for (const a of accounts) {
        vault.upsert({
          ...blankDraft('login', filter.k === 'folder' ? filter.id : ''),
          title: a.issuer || a.account || 'OTP',
          username: a.account,
          otp: a.uri,
        });
      }
    }).then(() => {
      setDraft(null);
      toast(`Đã thêm ${accounts.length} tài khoản có mã OTP`);
    });

  const save = async (d: ItemDraft) => {
    const id = vault.upsert(d);
    await session.commit();
    setDraft(null);
    setSelected(id);
    toast('Đã lưu');
  };

  const suggestions = useMemo(() => {
    if (!tab) return [];
    return items
      .map((i) => ({ i, score: pageScore(i, tab.host), touched: lastTouched(usage, i.id, i.modified) }))
      .filter((x) => x.score > 0)
      // Closest address first; among those, the login used (or added) most recently.
      .sort((a, b) => b.score - a.score || b.touched - a.touched || a.i.title.localeCompare(b.i.title, 'vi'))
      .map((x) => x.i);
  }, [items, tab, usage]);

  const fill = async (item: Item) => {
    if (!tab) return;
    if (item.signInWith) {
      // Nothing to type: the page shows which of its buttons to press, and with which account.
      await showSsoOnTab(tab, item).catch(() => {});
      used(item.id);
      toast(`Đăng nhập bằng ${PROVIDERS[item.signInWith].label}${item.username ? ` (${item.username})` : ''}: bấm nút được đánh dấu trên trang`);
      setTimeout(() => window.close(), 1800);
      return;
    }
    try {
      const r = await fillTab(tab, item);
      if (r.username || r.password || r.otp) used(item.id);
      if (!r.username && !r.password && !r.otp) {
        toast('Không tìm thấy ô đăng nhập trên trang này');
      } else if (r.code && !r.otp) {
        // The page has no code box yet (two-step logins ask for it on the next screen).
        const copied = await copyText(r.code, true).then(
          () => true,
          () => false,
        );
        toast(copied ? 'Đã điền. Mã OTP đã được copy để dán ở bước sau' : 'Đã điền. Mở lại KaiPass ở bước sau để điền mã OTP');
        setTimeout(() => window.close(), 1500);
      } else {
        toast('Đã điền');
        setTimeout(() => window.close(), 400);
      }
    } catch (e) {
      toast(`Không điền được: ${errorText(e)}`);
    }
  };

  const addFolder = () => {
    const name = window.prompt('Tên thư mục mới')?.trim();
    if (name) void change(() => pick({ k: 'folder', id: vault.createFolder(name) }));
  };

  const activeFolder = filter.k === 'folder' ? folders.find((f) => f.id === filter.id) : undefined;
  const heading =
    filter.k === 'all'
      ? 'Tất cả'
      : filter.k === 'fav'
        ? 'Yêu thích'
        : filter.k === 'type'
          ? TYPE_LABEL[filter.type]
          : filter.k === 'trash'
            ? 'Thùng rác'
            : (activeFolder?.name ?? 'Thư mục');

  const navItem = (f: Filter, icon: string, label: string, depth = 0) => {
    const active = JSON.stringify(f) === JSON.stringify(filter);
    const n = count(f);
    return (
      <button
        type="button"
        key={JSON.stringify(f)}
        className={`nav-item${active ? ' active' : ''}`}
        style={depth ? { paddingLeft: 10 + depth * 14 } : undefined}
        onClick={() => pick(f)}
      >
        <Icon name={icon} filled={icon === 'star' && active} />
        <span className="grow">{label}</span>
        {n > 0 && <span className="count">{n}</span>}
      </button>
    );
  };

  const open = (i: Item) => {
    used(i.id);
    setSelected(i.id);
    setDraft(null);
    setPane('detail');
  };

  const itemButton = (i: Item, active: boolean) => (
    <button type="button" className={`item${active ? ' active' : ''}`} onClick={() => open(i)}>
      <Avatar title={i.title} icon={i.type} url={i.url} id={i.id} />
      <span className="item-text">
        <span className="item-title">{i.title || '(không tên)'}</span>
        <span className="item-sub">{subtitle(i)}</span>
      </span>
      {i.favorite && (
        <span className="fav">
          <Icon name="star" filled />
        </span>
      )}
    </button>
  );

  const addMenu = (
      <div className="menu" role="menu">
        <div className="menu-title">Thêm mới</div>
        {TYPES.map((t) => (
          <button type="button" role="menuitem" key={t} onClick={() => startNew(t)}>
            <Icon name={t} /> {TYPE_LABEL[t]}
          </button>
        ))}
        <hr />
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setAdding(false);
            setPasting(true);
          }}
        >
          <Icon name="sparkle" /> Dán tin nhắn (Claude)…
        </button>
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setAdding(false);
            setScanning(true);
          }}
        >
          <Icon name="qr" /> Quét mã QR (OTP)…
        </button>
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setAdding(false);
            setImporting(true);
          }}
        >
          <Icon name="link" /> Từ link chia sẻ…
        </button>
      </div>
  );

  // A moment (a storage read) before the popup knows where it was left: show nothing rather than
  // flash the list and then jump.
  if (!ready) return <div className="app" aria-busy="true" />;

  return (
    <div className="shell">
      {/* Signed out of Google: said once, across the whole app, with a way back in and a way to carry on. */}
      {session.status === 'auth' && !skipAuth && (
        <div className="auth-bar" role="alert">
          <Icon name="alert" />
          <span className="grow">
            <strong>Phiên Google đã hết.</strong> Thay đổi mới chỉ lưu trên máy này cho tới khi bạn đăng nhập lại.
          </span>
          <button type="button" className="primary" onClick={() => void session.sync(true)}>
            <Icon name="login" /> Đăng nhập lại
          </button>
          <button type="button" onClick={() => setSkipAuth(true)}>
            Để sau
          </button>
        </div>
      )}
    <div className={`app pane-${pane}`}>
      <nav className="sidebar" aria-label="Bộ lọc">
        <div className="step-head">
          <Brand small />
          <span className="grow" />
          <IconButton icon="x" label="Đóng" className="only-narrow" onClick={() => setPane('list')} />
        </div>
        {navItem({ k: 'all' }, 'all', 'Tất cả')}
        {navItem({ k: 'fav' }, 'star', 'Yêu thích')}
        <div className="nav-title">Loại</div>
        {TYPES.map((t) => navItem({ k: 'type', type: t }, t, TYPE_LABEL[t]))}
        <div className="nav-title">
          Thư mục
          <IconButton icon="plus" label="Thêm thư mục" onClick={addFolder} />
        </div>
        {folders.map((f) => navItem({ k: 'folder', id: f.id }, 'folder', f.name, f.depth))}
        <div className="nav-gap" />
        {navItem({ k: 'trash' }, 'trash', 'Thùng rác')}
        <div className="nav-title">Công cụ</div>
        <button type="button" className="nav-item" onClick={() => setGenerating(true)}>
          <Icon name="dice" />
          <span className="grow">Tạo mật khẩu</span>
        </button>
        <button type="button" className="nav-item" onClick={() => setCheckingHealth(true)}>
          <Icon name="shield" />
          <span className="grow">Sức khoẻ mật khẩu</span>
        </button>
        <div className="grow" />
        <div className="side-foot">
          <button
            type="button"
            className={`sync sync-${session.status}`}
            data-tip={session.error || SYNC_TIP[session.status]}
            data-testid="sync-status"
            data-status={session.status}
            onClick={() => void session.sync(true)}
            disabled={session.status === 'local' || session.status === 'syncing'}
          >
            <span className="dot" />
            <span>{SYNC_LABEL[session.status]}</span>
          </button>
          <IconButton
            icon="settings"
            label="Cài đặt"
            onClick={() => {
              setSettings(true);
              // On a phone, closing Settings should land on the list, not the side menu.
              setPane('list');
            }}
          />
          <IconButton icon="lock" label="Khoá" onClick={() => onLock(session)} />
        </div>
      </nav>

      <section className="list" aria-label="Danh sách">
        <div className="list-head">
          <IconButton icon="menu" label="Mở bộ lọc" className="only-narrow" onClick={() => setPane('nav')} />
          <div className="search">
            <Icon name="search" />
            <input
              type="search"
              placeholder="Tìm kiếm"
              aria-label="Tìm kiếm"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {isPopup && <IconButton icon="external" label="Mở trong tab" onClick={openInTab} />}
          {session.status === 'auth' && (
            <IconButton icon="cloud" tone="danger" label="Đăng nhập lại Google" tip="Phiên Google đã hết. Bấm để đăng nhập lại và đồng bộ." className="needs-auth" onClick={() => void session.sync(true)} />
          )}
          <IconButton icon="lock" label="Khoá" className="only-narrow" onClick={() => onLock(session)} />
          <div className="menu-wrap">
            <button
              type="button"
              className="primary add-btn"
              onClick={() => setAdding(!adding)}
              aria-expanded={adding}
              aria-label="Thêm"
              data-tip="Thêm mục mới"
            >
              <Icon name="plus" />
            </button>
            {adding && !narrow && addMenu}
          </div>
        </div>

        {tab && !query && (
          <div className="suggest" data-testid="suggestions">
            <div className="suggest-title">
              <Icon name="login" /> <span className="grow">{tab.host}</span>
              <IconButton icon="settings" label="Cài đặt cho trang này" onClick={() => setSiteRules(true)} />
            </div>
            {suggestions.length === 0 && <p className="muted small">Chưa có đăng nhập cho trang này</p>}
            {suggestions.map((i) => (
              <div className="suggest-row" key={i.id}>
                {itemButton(i, false)}
                <button type="button" className="primary" onClick={() => void fill(i)} aria-label={`Điền ${i.title}`} data-tip="Điền vào trang">
                  Điền
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="list-title">
          <h2>{heading}</h2>
          <span className="count">{visible.length}</span>
          <span className="grow" />
          <select
            className="order"
            aria-label="Sắp xếp"
            data-tip="Sắp xếp danh sách"
            value={order}
            onChange={(e) => {
              const next = e.target.value as Order;
              setOrder(next);
              localStorage.setItem(ORDER_KEY, next);
            }}
          >
            {(Object.keys(ORDER_LABEL) as Order[]).map((o) => (
              <option key={o} value={o}>
                {ORDER_LABEL[o]}
              </option>
            ))}
          </select>
          {activeFolder && (
            <>
              <IconButton
                icon="edit"
                label="Đổi tên thư mục"
                onClick={() => {
                  const name = window.prompt('Tên mới', activeFolder.name)?.trim();
                  if (name) void change(() => vault.renameFolder(activeFolder.id, name));
                }}
              />
              <IconButton
                icon="trash"
                tone="danger"
                label="Xoá thư mục"
                tip="Xoá thư mục (giữ lại các mục bên trong)"
                onClick={() => {
                  if (!window.confirm(`Xoá thư mục "${activeFolder.name}"? Các mục bên trong được giữ lại, chuyển ra ngoài.`)) return;
                  void change(() => vault.deleteFolder(activeFolder.id));
                  setFilter({ k: 'all' });
                }}
              />
            </>
          )}
          {filter.k === 'trash' && visible.length > 0 && (
            <IconButton
              icon="trash"
              tone="danger"
              label="Dọn thùng rác"
              tip="Xoá hẳn mọi thứ trong thùng rác"
              onClick={() =>
                window.confirm('Xoá hẳn mọi thứ trong thùng rác? Không khôi phục được.') && void change(() => vault.emptyBin())
              }
            />
          )}
        </div>

        {session.error && (
          <p className="error banner" role="alert">
            <Icon name="alert" />
            <span>{session.error}</span>
          </p>
        )}

        <ul className="items">
          {visible.map((i) => (
            <li key={i.id}>{itemButton(i, i.id === selected && !draft)}</li>
          ))}
        </ul>
        {visible.length === 0 && (
          <div className="empty">
            <span className="empty-icon">
              <Icon name={query ? 'search' : items.length === 0 ? 'key' : filter.k === 'trash' ? 'trash' : 'all'} />
            </span>
            <p className="small">
              {query ? 'Không tìm thấy' : items.length === 0 ? 'Vault đang trống' : 'Không có mục nào'}
            </p>
            {items.length === 0 && !query && (
              <button type="button" className="primary" onClick={() => setAdding(true)}>
                <Icon name="plus" /> Thêm mục đầu tiên
              </button>
            )}
          </div>
        )}
      </section>

      {adding && narrow && (
        <>
          <div className="menu-backdrop" onClick={() => setAdding(false)} />
          {addMenu}
        </>
      )}

      {/* Phones: the things used most, within thumb's reach. */}
      <nav className="tabbar" aria-label="Điều hướng">
        <button type="button" className={filter.k === 'all' ? 'on' : ''} onClick={() => pick({ k: 'all' })}>
          <Icon name="all" />
          <span>Tất cả</span>
        </button>
        <button type="button" className={filter.k === 'fav' ? 'on' : ''} onClick={() => pick({ k: 'fav' })}>
          <Icon name="star" filled={filter.k === 'fav'} />
          <span>Yêu thích</span>
        </button>
        <button type="button" className="tab-add" aria-label="Thêm" aria-expanded={adding} onClick={() => setAdding(!adding)}>
          <Icon name="plus" />
        </button>
        <button type="button" onClick={() => setGenerating(true)}>
          <Icon name="dice" />
          <span>Tạo mật khẩu</span>
        </button>
        <button type="button" onClick={() => setSettings(true)}>
          <Icon name="settings" />
          <span>Cài đặt</span>
        </button>
      </nav>

      <main className="detail-pane">
        {draft ? (
          <ItemEditor
            key={draft.id ?? `new-${draft.type}`}
            initial={draft}
            folders={folders}
            onSave={save}
            onImportMany={importMany}
            onChange={(d) => {
              typing.current = d;
              remember(d);
            }}
            onCancel={() => {
              setDraft(null);
              if (!current) setPane('list');
            }}
          />
        ) : current ? (
          <ItemView
            key={current.id}
            item={current}
            vault={vault}
            drive={session.drive}
            change={change}
            onEdit={() => setDraft(current)}
            onBack={() => setPane('list')}
            onFill={tab && matchesPage(current, tab.host) ? () => void fill(current) : undefined}
          />
        ) : (
          <div className="empty">
            <span className="empty-icon">
              <Icon name="key" />
            </span>
            <p className="small">Chọn một mục</p>
          </div>
        )}
      </main>

      {pasting && (
        <AiPasteDialog
          vault={vault}
          onClose={() => setPasting(false)}
          onSaveKey={(key) => change(() => vault.setSetting('anthropicKey', key))}
          onEdit={(d) => {
            setPasting(false);
            setDraft({ ...d, folderId: filter.k === 'folder' ? filter.id : '' });
            setPane('detail');
          }}
          onOpenSettings={() => {
            setPasting(false);
            setSettings('ai');
          }}
          onAddAll={async (drafts) => {
            await change(() => {
              for (const d of drafts) vault.upsert({ ...d, folderId: filter.k === 'folder' ? filter.id : '' });
            });
            setPasting(false);
            toast(`Đã thêm ${drafts.length} mục`);
          }}
        />
      )}

      {scanning && (
        <QrScanDialog
          onClose={() => setScanning(false)}
          onFound={(result, page) => {
            setScanning(false);
            if (result.accounts.length > 1) return importMany(result.accounts);
            const a = result.accounts[0];
            setDraft({
              ...blankDraft('login', filter.k === 'folder' ? filter.id : ''),
              title: a.issuer || a.account || page?.host || '',
              username: a.account,
              otp: a.uri,
              url: page ? `https://${page.host}` : '',
            });
            setPane('detail');
          }}
        />
      )}

      {importing && (
        <ImportShareDialog
          onClose={() => setImporting(false)}
          onUse={(shared) => {
            setImporting(false);
            setDraft(sharedToDraft(shared));
            setPane('detail');
          }}
        />
      )}

      {generating && (
        <Modal title="Tạo mật khẩu" icon="dice" onClose={() => setGenerating(false)}>
          <Generator
            useLabel="Chép mật khẩu"
            useIcon="copy"
            onUse={(password) => {
              void copyText(password, true).then(
                () => toast('Đã chép mật khẩu · tự xoá sau ít phút'),
                () => toast('Không chép được'),
              );
              setGenerating(false);
            }}
          />
        </Modal>
      )}

      {quick && (
        <QuickSearch
          items={items}
          usage={usage}
          onUsed={used}
          onClose={() => setQuick(false)}
          onOpen={(id) => {
            setQuick(false);
            const i = items.find((x) => x.id === id);
            if (i) open(i);
          }}
        />
      )}
      {siteRules && tab && <SiteRulesDialog host={tab.host} onClose={() => setSiteRules(false)} />}

      {checkingHealth && (
        <HealthDialog
          vault={vault}
          onClose={() => setCheckingHealth(false)}
          onOpen={(id) => {
            const i = items.find((x) => x.id === id);
            if (i) open(i);
          }}
        />
      )}

      {isAndroid && <AndroidSave session={session} />}

      {settings && (
        <Settings
          session={session}
          initialTab={settings === true ? undefined : settings}
          onClose={() => setSettings(false)}
          onReplace={onReplace}
        />
      )}
    </div>
    </div>
  );
}
