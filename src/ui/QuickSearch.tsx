/**
 * Desktop app: the quick search the global shortcut (Ctrl/Cmd+Shift+Space) brings up from any app.
 * Type a few letters, Enter copies the password and KaiPass steps aside, back to the app you were in.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { desktop, onDesktop } from '../lib/desktop';
import { parseOtp, totp } from '../lib/totp';
import type { Usage } from '../lib/usage';
import type { Item } from '../lib/vault';
import { Avatar, copyText, errorText, Icon, useToast } from './bits';

// The shortcut can be pressed while KaiPass is locked: remember it until the vault is open.
let pending = false;
const listeners = new Set<() => void>();
onDesktop('quick', () => {
  pending = true;
  listeners.forEach((f) => f());
});

/** Calls `open` when the shortcut was pressed, now or earlier while the vault was locked. */
export function useQuickShortcut(open: () => void) {
  const ref = useRef(open);
  ref.current = open;
  useEffect(() => {
    const run = () => {
      if (!pending) return;
      pending = false;
      ref.current();
    };
    listeners.add(run);
    run();
    return () => {
      listeners.delete(run);
    };
  }, []);
}

type What = 'password' | 'username' | 'otp';
const WHAT_LABEL: Record<What, string> = { password: 'mật khẩu', username: 'tên đăng nhập', otp: 'mã OTP' };

export function QuickSearch({ items, usage, onUsed, onOpen, onClose }: { items: Item[]; usage: Usage; onUsed: (id: string) => void; onOpen: (id: string) => void; onClose: () => void }) {
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    const live = items.filter((i) => !i.trashed && (i.password || i.username || i.otp));
    const score = (i: Item) => (usage[i.id]?.n ?? 0) * 1e13 + (usage[i.id]?.t ?? 0);
    if (!q) return live.sort((a, b) => score(b) - score(a) || a.title.localeCompare(b.title, 'vi')).slice(0, 8);
    const rank = (i: Item) => {
      const t = i.title.toLowerCase();
      if (t.startsWith(q)) return 0;
      if (t.includes(q)) return 1;
      if (i.url.toLowerCase().includes(q)) return 2;
      return i.username.toLowerCase().includes(q) ? 3 : 9;
    };
    return live
      .map((i) => [i, rank(i)] as const)
      .filter(([, r]) => r < 9)
      .sort((a, b) => a[1] - b[1] || score(b[0]) - score(a[0]) || a[0].title.localeCompare(b[0].title, 'vi'))
      .slice(0, 8)
      .map(([i]) => i);
  }, [items, usage, query]);
  useEffect(() => setAt(0), [query]);
  const current = found[Math.min(at, found.length - 1)];

  const leave = () => {
    onClose();
    void desktop('hideWindow').catch(() => {});
  };

  const copy = async (item: Item, what: What) => {
    try {
      const value = what === 'otp' ? await totp(parseOtp(item.otp)) : what === 'username' ? item.username : item.password;
      if (!value) {
        toast(`${item.title} không có ${WHAT_LABEL[what]}`);
        return;
      }
      await copyText(value, what !== 'username');
      onUsed(item.id);
      toast(`Đã chép ${WHAT_LABEL[what]} của ${item.title}`);
      leave();
    } catch (e) {
      toast(`Không chép được: ${errorText(e)}`);
    }
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (found.length) setAt((a) => (a + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length);
    } else if (e.key === 'Enter' && current) {
      e.preventDefault();
      void copy(current, e.ctrlKey || e.metaKey ? 'otp' : e.shiftKey ? 'username' : current.password ? 'password' : 'username');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      leave();
    }
  };

  return (
    <div className="backdrop quick-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="quick" role="dialog" aria-modal="true" aria-label="Tìm nhanh">
        <div className="search">
          <Icon name="search" />
          <input
            ref={input}
            type="search"
            aria-label="Tìm nhanh"
            placeholder="Tìm tài khoản…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <ul className="quick-list" role="listbox" aria-label="Kết quả">
          {found.map((item, i) => (
            <li key={item.id} role="option" aria-selected={item === current} className={item === current ? 'on' : ''} onMouseEnter={() => setAt(i)}>
              <button type="button" className="quick-item" onClick={() => void copy(item, item.password ? 'password' : 'username')} onDoubleClick={() => onOpen(item.id)}>
                <Avatar title={item.title} icon={item.type} url={item.url} id={item.id} size={30} />
                <span className="item-text">
                  <span className="item-title">{item.title || '(không tên)'}</span>
                  <span className="item-sub">{item.username}</span>
                </span>
              </button>
              {item === current && (
                <span className="quick-actions">
                  {item.username && (
                    <button type="button" onClick={() => void copy(item, 'username')} title="Shift+Enter">
                      Tên
                    </button>
                  )}
                  {item.password && (
                    <button type="button" onClick={() => void copy(item, 'password')} title="Enter">
                      Mật khẩu
                    </button>
                  )}
                  {item.otp && (
                    <button type="button" onClick={() => void copy(item, 'otp')} title="Ctrl+Enter">
                      OTP
                    </button>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
        {found.length === 0 && <p className="muted small center">{query ? 'Không tìm thấy' : 'Vault đang trống'}</p>}
        <p className="quick-keys muted small">
          <kbd>Enter</kbd> mật khẩu · <kbd>Shift+Enter</kbd> tên đăng nhập · <kbd>Ctrl+Enter</kbd> mã OTP · <kbd>Esc</kbd> đóng
        </p>
      </div>
    </div>
  );
}
