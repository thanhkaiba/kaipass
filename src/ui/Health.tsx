import { useMemo, useState } from 'react';
import { checkBreaches, vaultHealth, type Issue, type ItemHealth } from '../lib/health';
import type { Vault } from '../lib/vault';
import { Avatar, errorText, Icon, Modal } from './bits';

const ISSUE: Record<Issue, { label: string; tip: string; icon: string }> = {
  breached: { label: 'Bị lộ', tip: 'Mật khẩu có trong các vụ rò rỉ dữ liệu: kẻ gian thử nó đầu tiên. Đổi ngay.', icon: 'alert' },
  weak: { label: 'Yếu', tip: 'Ngắn, phổ biến hoặc dễ đoán. Đổi sang mật khẩu do KaiPass tạo.', icon: 'key' },
  reused: { label: 'Dùng lại', tip: 'Dùng chung cho nhiều tài khoản: lộ ở một trang là mất cả những trang kia.', icon: 'copy' },
  old: { label: 'Lâu chưa đổi', tip: 'Hơn một năm chưa đổi.', icon: 'clock' },
  no2fa: { label: 'Chưa có mã 2 lớp', tip: 'Trang này có xác thực 2 lớp bằng ứng dụng (mã OTP). Bật trên trang rồi lưu mã bí mật vào KaiPass.', icon: 'shield' },
};
const ORDER: Issue[] = ['breached', 'weak', 'reused', 'old', 'no2fa'];

/** Breach counts found this session, so reopening the dialog does not ask again. */
let lastBreaches: Map<string, number> | undefined;

export function HealthDialog({ vault, onOpen, onClose }: { vault: Vault; onOpen: (id: string) => void; onClose: () => void }) {
  const [breaches, setBreaches] = useState(lastBreaches);
  const [show, setShow] = useState<Issue | 'all'>('all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const health = useMemo(() => vaultHealth(vault, breaches), [vault, breaches]);
  const count = (k: Issue) => health.filter((h) => h.issues.includes(k)).length;
  const withIssues = health.filter((h) => h.issues.length > 0);
  const listed = (show === 'all' ? withIssues : health.filter((h) => h.issues.includes(show))).sort(
    (a, b) => ORDER.indexOf(a.issues[0]) - ORDER.indexOf(b.issues[0]) || a.item.title.localeCompare(b.item.title, 'vi'),
  );
  const withPassword = health.filter((h) => h.item.password).length;
  const score = withPassword ? Math.round((100 * health.filter((h) => h.item.password && !h.issues.some((i) => i !== 'no2fa')).length) / withPassword) : 100;

  const check = async () => {
    setBusy(true);
    setError('');
    try {
      const found = await checkBreaches(health.map((h) => h.item.password));
      lastBreaches = found;
      setBreaches(found);
      setShow(health.some((h) => (found.get(h.item.password) ?? 0) > 0) ? 'breached' : 'all');
    } catch (e) {
      setError(`Không kiểm tra được rò rỉ: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const note = (h: ItemHealth) =>
    h.issues
      .map((i) =>
        i === 'reused'
          ? `Dùng chung với ${h.reusedWith} tài khoản khác`
          : i === 'breached'
            ? `Lộ ${h.breaches!.toLocaleString('vi-VN')} lần`
            : i === 'old'
              ? `Đặt từ ${new Date(h.since).toLocaleDateString('vi-VN')}`
              : ISSUE[i].label,
      )
      .join(' · ');

  return (
    <Modal title="Sức khoẻ mật khẩu" icon="shield" onClose={onClose} wide full>
      <div className="health" data-testid="health">
        <div className="health-score">
          <span className={`score ${score >= 80 ? 'good' : score >= 50 ? 'fair' : 'bad'}`} data-testid="health-score">
            {score}
          </span>
          <div className="grow">
            <strong>{withIssues.length === 0 ? 'Mọi thứ đều ổn' : `${withIssues.length} tài khoản nên xem lại`}</strong>
            <p className="muted small">
              {withPassword} mật khẩu · tính ngay trên máy này.{' '}
              {breaches ? 'Đã kiểm tra rò rỉ.' : 'Chưa kiểm tra rò rỉ.'}
            </p>
          </div>
        </div>
        {!breaches && (
          <div className="setting-panel">
            <p className="small">
              Kiểm tra mật khẩu có nằm trong các vụ rò rỉ dữ liệu không (Have I Been Pwned). Mật khẩu không rời máy: KaiPass chỉ gửi 5 ký tự
              đầu của mã băm SHA-1, rồi tự so phần còn lại.
            </p>
            <button type="button" className="primary" disabled={busy || withPassword === 0} onClick={() => void check()}>
              <Icon name="shield" /> {busy ? 'Đang kiểm tra…' : 'Kiểm tra rò rỉ'}
            </button>
          </div>
        )}
        {error && (
          <p className="error" role="alert">
            <Icon name="alert" />
            <span>{error}</span>
          </p>
        )}
        <div className="chips" role="tablist" aria-label="Loại vấn đề">
          <button type="button" role="tab" aria-selected={show === 'all'} className={show === 'all' ? 'on' : ''} onClick={() => setShow('all')}>
            Tất cả <span className="count">{withIssues.length}</span>
          </button>
          {ORDER.map((k) => (
            <button
              type="button"
              role="tab"
              key={k}
              aria-selected={show === k}
              className={`${show === k ? 'on' : ''} issue-${k}`}
              data-tip={ISSUE[k].tip}
              onClick={() => setShow(k)}
              disabled={k === 'breached' && !breaches}
            >
              {ISSUE[k].label} <span className="count">{count(k)}</span>
            </button>
          ))}
        </div>
        {show !== 'all' && <p className="muted small">{ISSUE[show].tip}</p>}
        <ul className="items">
          {listed.map((h) => (
            <li key={h.item.id}>
              <button
                type="button"
                className="item"
                onClick={() => {
                  onOpen(h.item.id);
                  onClose();
                }}
              >
                <Avatar title={h.item.title} icon={h.item.type} url={h.item.url} id={h.item.id} />
                <span className="item-text">
                  <span className="item-title">{h.item.title || '(không tên)'}</span>
                  <span className="item-sub">{note(h)}</span>
                </span>
                <span className="health-tags">
                  {h.issues.map((i) => (
                    <span key={i} className={`tag issue-${i}`} title={ISSUE[i].label}>
                      <Icon name={ISSUE[i].icon} size={13} />
                    </span>
                  ))}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {listed.length === 0 && <p className="muted small center">Không có tài khoản nào ở mục này.</p>}
      </div>
    </Modal>
  );
}
