const AUTOLOCK_KEY = 'kaipass.autolock';
const CLIP_CLEAR_KEY = 'kaipass.clipClear';
const MAX_SESSION_KEY = 'kaipass.maxSession';
const REAUTH_KEY = 'kaipass.reauth';

/** Minutes of inactivity before the vault locks; 0 means never. */
export function autoLockMinutes(): number {
  const v = Number(localStorage.getItem(AUTOLOCK_KEY) ?? 10);
  return Number.isFinite(v) && v >= 0 ? v : 10;
}

export function setAutoLockMinutes(minutes: number): void {
  localStorage.setItem(AUTOLOCK_KEY, String(minutes));
}

/** Seconds before the clipboard is cleared after copying a secret; 0 means never. */
export function clipClearSeconds(): number {
  const v = Number(localStorage.getItem(CLIP_CLEAR_KEY) ?? 30);
  return Number.isFinite(v) && v >= 0 ? v : 30;
}

export function setClipClearSeconds(seconds: number): void {
  localStorage.setItem(CLIP_CLEAR_KEY, String(seconds));
}

/** Maximum session duration in hours; 0 means unlimited. */
export function maxSessionHours(): number {
  const v = Number(localStorage.getItem(MAX_SESSION_KEY) ?? 4);
  return Number.isFinite(v) && v >= 0 ? v : 4;
}

export function setMaxSessionHours(hours: number): void {
  localStorage.setItem(MAX_SESSION_KEY, String(hours));
}

/** Whether to require re-authentication before revealing a password. */
export function reauthEnabled(): boolean {
  return localStorage.getItem(REAUTH_KEY) === '1';
}

export function setReauthEnabled(on: boolean): void {
  localStorage.setItem(REAUTH_KEY, on ? '1' : '0');
}

export type AiBackend = 'api' | 'claude-code';
const AI_BACKEND_KEY = 'kaipass.aiBackend';

/** How this device runs the AI helpers. Per device: Claude Code is installed on some computers only. */
export function aiBackend(): AiBackend {
  return localStorage.getItem(AI_BACKEND_KEY) === 'claude-code' ? 'claude-code' : 'api';
}

export function setAiBackend(b: AiBackend): void {
  localStorage.setItem(AI_BACKEND_KEY, b);
}
