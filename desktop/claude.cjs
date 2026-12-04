/**
 * Runs Claude Code (the `claude` command installed on this computer) for KaiPass's AI helpers, so
 * they work with the user's own Claude Code sign-in instead of an API key. Shared by the desktop
 * app and by the native messaging host the browser extension talks to.
 *
 * Claude Code runs locked down: no tools, no MCP servers, no CLAUDE.md, plugins or hooks, nothing
 * saved, in an empty temporary folder. What the user pasted goes in on stdin, never on the command
 * line.
 */
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const isWin = process.platform === 'win32';
const MODEL = /^[a-z0-9][a-z0-9.\-[\]]{0,63}$/i;
const MEDIA = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

class ClaudeError extends Error {}

function findClaude() {
  if (process.env.KAIPASS_CLAUDE_BIN) return process.env.KAIPASS_CLAUDE_BIN;
  const home = os.homedir();
  // Apps opened from the Dock or Start menu do not get the shell's PATH, so look where the
  // installers put it too. On Windows only claude.exe: a .cmd shim would need a shell.
  const dirs = [
    ...(process.env.PATH || '').split(path.delimiter),
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.npm-global', 'bin'),
    ...(isWin ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']),
  ];
  const name = isWin ? 'claude.exe' : 'claude';
  for (const dir of dirs) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* not here */
    }
  }
  return null;
}

function envFor(token) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = String(token);
  return env;
}

const NOT_INSTALLED = isWin
  ? 'Chưa thấy Claude Code (claude.exe) trên máy này. Cài bằng bộ cài chính thức rồi thử lại.'
  : 'Chưa thấy lệnh "claude" trên máy này. Cài Claude Code rồi thử lại.';
/** What the CLI and the API say when the sign-in or token is not accepted. */
const AUTH_ERROR = /not logged in|please run \/login|invalid api key|invalid bearer token|authentication_error|oauth token (?:has )?(?:expired|been revoked|is invalid)|\b401\b/i;
const LIMIT_ERROR = /usage limit|limit reached|rate[ _-]?limit|\b429\b|overloaded/i;
const NOT_SIGNED_IN = 'Claude Code chưa đăng nhập trên máy này. Chạy "claude" trong Terminal để đăng nhập, hoặc dán token từ "claude setup-token" vào Cài đặt → Claude AI.';

function exec(bin, args, env) {
  return new Promise((resolve) => {
    execFile(bin, args, { env, timeout: 20_000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) =>
      resolve({ err, stdout: String(stdout), stderr: String(stderr) }),
    );
  });
}

/**
 * Whether Claude Code is installed here and signed in (with its own login, or with `token`).
 * `auth status` trusts a token without asking Anthropic, so `verify` also makes one tiny request
 * with it: for checking a token before it is saved.
 */
async function status({ token, verify } = {}) {
  const bin = findClaude();
  if (!bin) return { installed: false, version: '', loggedIn: false, method: '' };
  const env = envFor(token);
  const v = await exec(bin, ['--version'], env);
  if (v.err) return { installed: false, version: '', loggedIn: false, method: '', error: (v.stderr || v.err.message).trim().slice(0, 300) };
  const a = await exec(bin, ['auth', 'status', '--json'], env);
  let auth = {};
  try {
    auth = JSON.parse(a.stdout);
  } catch {
    /* older versions: treat as unknown */
  }
  const out = { installed: true, version: v.stdout.trim().split(/\s/)[0], loggedIn: !!auth.loggedIn, method: String(auth.authMethod || '') };
  if (verify && token && out.loggedIn) {
    try {
      await run({
        system: 'Reply with {"ok": true}.',
        text: 'ok',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        model: 'haiku',
        token,
        timeoutMs: 45_000,
      });
    } catch (e) {
      return { ...out, loggedIn: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return out;
}

/**
 * One request to Claude Code with a JSON schema for the answer; resolves to the structured output.
 * `images` are { mediaType, data (base64) }.
 */
async function run({ system, text, images = [], schema, model, token, timeoutMs = 300_000 }) {
  if (!MODEL.test(String(model || ''))) throw new ClaudeError('Tên mô hình không hợp lệ');
  if (typeof system !== 'string' || !schema || typeof schema !== 'object') throw new ClaudeError('Yêu cầu không hợp lệ');
  const bin = findClaude();
  if (!bin) throw new ClaudeError(NOT_INSTALLED);
  const content = [
    ...images.map((img) => {
      if (!MEDIA.includes(img?.mediaType) || typeof img.data !== 'string') throw new ClaudeError('Ảnh không hợp lệ');
      return { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } };
    }),
    { type: 'text', text: String(text || '') },
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaipass-claude-'));
  try {
    const systemFile = path.join(dir, 'system.txt');
    fs.writeFileSync(systemFile, system, { mode: 0o600 });
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--safe-mode',
      '--tools', '',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--permission-prompts', 'none',
      '--model', String(model),
      '--effort', 'low',
      '--system-prompt-file', systemFile,
      '--json-schema', JSON.stringify(schema),
    ];
    const out = await new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd: dir, env: envFor(token), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new ClaudeError('Claude Code trả lời quá lâu, thử lại'));
      }, timeoutMs);
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new ClaudeError(`Không chạy được Claude Code: ${e.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
    });
    let result = null;
    for (const line of out.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const m = JSON.parse(line);
        if (m.type === 'result') result = m;
      } catch {
        /* a partial or non-JSON line */
      }
    }
    const said = String(result?.result || out.stderr || '').trim();
    if (result?.stop_reason === 'refusal') throw new ClaudeError('Claude từ chối xử lý nội dung này');
    if (result?.stop_reason === 'max_tokens') throw new ClaudeError('Nội dung quá dài, hãy dán từng phần');
    if (!result || result.is_error || result.subtype !== 'success') {
      if (LIMIT_ERROR.test(said)) throw new ClaudeError(`Claude Code đang hết lượt dùng hoặc quá tải, thử lại sau. (${said.slice(0, 200)})`);
      if (AUTH_ERROR.test(said)) throw new ClaudeError(NOT_SIGNED_IN);
      throw new ClaudeError(`Claude Code báo lỗi: ${said.slice(0, 300) || `mã thoát ${out.code}`}`);
    }
    if (result.structured_output == null) throw new ClaudeError('Claude Code trả về kết quả không đọc được, thử lại');
    return result.structured_output;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { status, run, findClaude, ClaudeError };
