/**
 * Claude Code on this computer, as a way to run KaiPass's AI helpers with the user's own Claude
 * Code sign-in. The desktop app runs the `claude` command itself; the browser extension asks the
 * desktop app's native messaging host to (desktop/host.cjs). Web pages and Android cannot.
 */
import { desktop, isDesktop } from './desktop';
import { isExtension } from './platform';

export const NATIVE_HOST = 'io.github.thanhkaiba.kaipass';

/** Whether this copy of KaiPass can reach Claude Code at all. */
export const claudeCodeHere = isDesktop || isExtension;

export interface ClaudeCodeStatus {
  installed: boolean;
  version: string;
  loggedIn: boolean;
  method: string;
  error?: string;
}

export interface ClaudeCodeRequest {
  system: string;
  text: string;
  images: { mediaType: string; data: string }[];
  schema: object;
  model: string;
  token: string;
}

export class ClaudeCodeError extends Error {}

const NO_HOST =
  'Chưa có KaiPass Desktop trên máy này. Cài và mở KaiPass Desktop một lần để extension dùng được Claude Code, rồi thử lại. Trên Mac: kéo KaiPass vào thư mục Applications rồi mở từ đó (mở thẳng từ file .dmg thì không được).';

/** Extension only: asks for the "talk to apps on this computer" permission. Call it from a click. */
export async function allowClaudeCode(): Promise<boolean> {
  if (!isExtension) return true;
  // Straight from the click: awaiting anything first can lose the click, and Chrome then refuses
  // to ask. Already allowed resolves true without a prompt.
  return chrome.permissions.request({ permissions: ['nativeMessaging'] });
}

async function viaHost<T>(message: Record<string, unknown>): Promise<T> {
  if (!(await chrome.permissions.contains({ permissions: ['nativeMessaging'] }))) {
    throw new ClaudeCodeError('Extension chưa được phép nói chuyện với app trên máy. Vào Cài đặt → Claude AI, bấm "Kiểm tra".');
  }
  let reply: { ok: boolean; result?: T; error?: string } | undefined;
  try {
    reply = await chrome.runtime.sendNativeMessage(NATIVE_HOST, message);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new ClaudeCodeError(/not found|forbidden|exited/i.test(msg) ? NO_HOST : `Không gọi được KaiPass Desktop: ${msg}`);
  }
  if (!reply?.ok) throw new ClaudeCodeError(reply?.error || 'KaiPass Desktop không trả lời');
  return reply.result as T;
}

async function call<T>(method: 'status' | 'run', args: Record<string, unknown>): Promise<T> {
  if (isDesktop) {
    try {
      return await desktop<T>(method === 'status' ? 'claudeStatus' : 'claudeRun', args);
    } catch (e) {
      throw new ClaudeCodeError(e instanceof Error ? e.message : String(e));
    }
  }
  if (isExtension) return viaHost<T>({ method, ...args });
  throw new ClaudeCodeError('Claude Code chỉ dùng được trong KaiPass Desktop hoặc extension trên máy tính');
}

/** `verify`: also try the token with one tiny request (Claude Code alone trusts any token). */
export const claudeCodeStatus = (token: string, verify = false) => call<ClaudeCodeStatus>('status', { token, verify });

export const runClaudeCode = (req: ClaudeCodeRequest) => call<unknown>('run', { ...req });
