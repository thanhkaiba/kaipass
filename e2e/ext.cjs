// Loads the built extension into Chromium and checks autofill against local test pages.
// Run: KAIPASS_TEST_HOSTS=1 npm run build:ext && npm run e2e:ext
// The test build is granted access to localhost because a test cannot click the toolbar icon,
// which is what grants access to the current tab in real use.
const { createHmac } = require('node:crypto');
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { fakeDrive } = require('./fake-drive.cjs');
const { relyingParty, PASSKEY_PAGE } = require('./webauthn-rp.cjs');
const QRCode = require('qrcode');
const kdbxweb = require('kdbxweb');
const { argon2id, argon2d } = require('hash-wasm');

kdbxweb.CryptoEngine.setArgon2Impl(async (password, salt, memory, iterations, length, parallelism, type) => {
  const out = await (type === 2 ? argon2id : argon2d)({
    password: new Uint8Array(password), salt: new Uint8Array(salt), memorySize: memory,
    iterations, hashLength: length, parallelism, outputType: 'binary',
  });
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
});

/** Plays "another device": adds a login to the vault file on the fake Drive. */
async function addOnOtherDevice(drive, title, url, username, password) {
  const cred = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(PW));
  const db = await kdbxweb.Kdbx.load(new Uint8Array(drive.state.file).buffer, cred);
  const entry = db.createEntry(db.getDefaultGroup());
  entry.fields.set('Title', title);
  entry.fields.set('UserName', username);
  entry.fields.set('Password', kdbxweb.ProtectedValue.fromString(password));
  entry.fields.set('URL', url);
  entry.times.update();
  drive.state.file = Buffer.from(await db.save());
  drive.state.rev++;
}

const EXT_DIR = join(__dirname, '..', 'dist-ext');
const EXT_ID = 'eokdpgifmehmgjoelmomohkajehodpeg';
const PORT = 4190;
const PW = 'correct horse battery';
const SECRET_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const shots = process.env.SHOTS_DIR;

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
}

function codes() {
  const at = (t) => {
    const counter = Buffer.alloc(8);
    counter.writeUInt32BE(Math.floor(t / 30000), 4);
    const mac = createHmac('sha1', '12345678901234567890').update(counter).digest();
    const off = mac[mac.length - 1] & 15;
    return String((mac.readUInt32BE(off) & 0x7fffffff) % 1e6).padStart(6, '0');
  };
  return [at(Date.now() - 30000), at(Date.now())];
}

const PAGES = {
  '/login': `<form><input name="email" type="email" placeholder="Email"><input name="pass" type="password"><button>Sign in</button></form>`,
  '/react': `<div id="out"></div><input id="u" autocomplete="username"><input id="p" type="password" autocomplete="current-password">
    <script>for (const id of ['u','p']) document.getElementById(id).addEventListener('input', (e) => { document.getElementById('out').dataset[id] = e.target.value; });</script>`,
  '/signup': `<form><input name="search" placeholder="Search"></form><form><input name="username"><input name="new" type="password" autocomplete="new-password"><input name="confirm" type="password" autocomplete="new-password"></form>`,
  '/register': `<h1>Create your account</h1><form method="post" action="/welcome"><input name="fullname" placeholder="Full name"><input name="email" type="email" placeholder="Email"><input name="password" type="password" placeholder="Password"><input name="password_confirm" type="password" placeholder="Confirm password"><button type="submit">Create account</button></form>`,
  '/change': `<form method="post" action="/welcome"><input name="current" type="password" autocomplete="current-password"><input name="newpw" type="password" placeholder="New password"><input name="again" type="password" placeholder="Repeat"><button type="submit">Save</button></form>`,
  '/flow-user': `<h1>Sign in</h1><form method="post" action="/flow-pass"><input name="identifier" autocomplete="username" placeholder="Email"><button type="submit">Next</button></form>`,
  '/flow-pass': `<form method="post" action="/flow-otp"><input name="password" type="password" autocomplete="current-password"><button type="button" aria-label="Show password">eye</button><button type="submit">Sign in</button></form>`,
  '/flow-otp': `<h1>Two-step verification</h1><form method="post" action="/flow-done"><input name="code" autocomplete="one-time-code" inputmode="numeric"><button type="submit">Verify</button></form>`,
  '/flow-done': `<h1>Signed in</h1>`,
  // Okta (as on Airship's sign-in): the password box and the code box are both "credentials.passcode".
  '/okta-user': `<h2>Sign In</h2><form method="post" action="/okta-pass"><label for="u">Username</label><input id="u" name="identifier" autocomplete="username"><button type="submit">Next</button></form>`,
  '/okta-pass': `<h2>Verify with your password</h2><form method="post" action="/okta-code"><label for="p">Password</label><input id="p" type="password" name="credentials.passcode" autocomplete="current-password"><button type="submit">Verify</button></form>`,
  '/okta-code': `<h2>Verify with Google Authenticator</h2><form method="post" action="/flow-done"><label for="c">Enter code</label><input id="c" name="credentials.passcode" autocomplete="one-time-code"><button type="submit">Verify</button></form>`,
  '/passkey': PASSKEY_PAGE,
  '/user-first': `<form><input name="identifier" type="text" autocomplete="username"><button>Next</button></form>`,
  '/otp': `<form><input name="code" autocomplete="one-time-code" inputmode="numeric"></form>`,
  '/digits': `<form>${'<input class="d" maxlength="1" inputmode="numeric">'.repeat(6)}</form>`,
  '/hidden': `<form><input name="email" style="display:none"><input name="pass" type="password" style="display:none"><input name="user" type="text"><input name="password" type="password"></form>`,
  '/signin': `<form method="post" action="/welcome"><input name="email" type="text" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>`,
  '/username-step': `<form method="post" action="/password-step"><input name="identifier" autocomplete="username"><button type="submit">Next</button></form>`,
  '/password-step': `<form method="post" action="/welcome"><input name="password" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>`,
  '/spa': `<div><input id="u" autocomplete="username"><input id="p" type="password"><button type="button" id="go">Sign in</button></div><p id="msg"></p>
    <script>document.getElementById('go').addEventListener('click', () => { document.getElementById('msg').textContent = 'Welcome'; });</script>`,
  '/welcome': `<h1>Welcome</h1>`,
  '/pw-only': `<h1>Enter your password</h1><form method="post" action="/welcome"><input name="password" type="password" autocomplete="current-password"><button type="submit">Unlock</button></form>`,
  '/checkout': `<h1>Thanh toán</h1><form><input name="ccname" autocomplete="cc-name"><input name="ccnum" autocomplete="cc-number"><input name="ccexp" autocomplete="cc-exp" placeholder="MM/YY"><input name="cvc" autocomplete="cc-csc"></form>`,
  '/checkout2': `<form><input name="cardnumber" placeholder="Card number"><select name="exp-month">${Array.from({ length: 12 }, (_, i) => `<option>${String(i + 1).padStart(2, '0')}</option>`).join('')}</select><select name="exp-year">${[2027, 2028, 2029, 2030].map((y) => `<option>${y}</option>`).join('')}</select><input name="cvv" placeholder="CVV"></form>`,
  '/shipping': `<h1>Giao hàng</h1><form><input name="fullname" autocomplete="name"><textarea name="address" autocomplete="street-address"></textarea><input name="phone" autocomplete="tel"></form>`,
  // Laid out like Apple's payment page: the words beside each box, no <label>, no autocomplete.
  '/pay': `<h1>Payment Method</h1><style>.r{display:flex;gap:12px;margin:6px 0}.r>div:first-child{width:160px}</style>
    <div class="r"><div>Card Number</div><div><input name="f1"></div></div>
    <div class="r"><div>Expiration Date</div><div><select name="s1"><option value="">MM</option>${Array.from({ length: 12 }, (_, i) => `<option>${String(i + 1).padStart(2, '0')}</option>`).join('')}</select><select name="s2"><option value="">YYYY</option>${Array.from({ length: 10 }, (_, i) => `<option>${2026 + i}</option>`).join('')}</select></div></div>
    <div class="r"><div>Security Code</div><div><input name="f2"></div></div>
    <h2>Billing Information</h2>
    <div class="r"><div>Country/Region:</div><div><select name="c1"><option value="US">United States</option><option value="VN">Viet Nam</option></select></div></div>
    <div class="r"><div>Address Line 1:</div><div><input name="a1"></div></div>
    <div class="r"><div>Address Line 2:</div><div><input name="a2" placeholder="(Optional)"></div></div>
    <div class="r"><div>City/Town:</div><div><input name="a3"></div></div>
    <div class="r"><div>State, Province, or Region:</div><div><select name="a4"><option value="">Choose</option><option value="HN">Ha Noi</option><option value="HY">Hung Yen</option></select></div></div>
    <div class="r"><div>Postal Code:</div><div><input name="a5" placeholder="83179"></div></div>
    <div class="r"><div>Phone:</div><div><input name="ph"></div></div>
    <button type="button" id="go">Continue</button><script>document.getElementById('go').addEventListener('click', () => { location.href = '/welcome'; });</script>`,
  '/ship2': `<h1>Giao hàng</h1><form onsubmit="event.preventDefault(); location.href='/welcome'"><input name="n" autocomplete="name"><input name="s" autocomplete="address-line1"><input name="c" autocomplete="address-level2"><input name="t" autocomplete="tel"><button type="submit">Tiếp tục</button></form>`,
  // The card boxes in a payment provider's frame from another origin, as Stripe does it.
  '/stripe': `<h1>Checkout</h1><iframe src="http://127.0.0.1:${PORT}/card-frame" width="420" height="160"></iframe>
    <button type="button" id="paybtn">Pay</button><script>document.getElementById('paybtn').addEventListener('click', () => { location.href = '/welcome'; });</script>`,
  '/card-frame': `<input name="cardnumber" autocomplete="cc-number" placeholder="Card number"><input name="exp-date" autocomplete="cc-exp" placeholder="MM / YY"><input name="cvc" autocomplete="cc-csc" placeholder="CVC">`,
  '/odd': `<p>Mã nhân viên</p><input name="field1"><p>Ghi chú</p><input name="field2">`,
  '/low': `<form style="margin-top:420px"><input name="email" type="email" autocomplete="username"><input name="pass" type="password"></form>`,
  // "Sign in with Google / Zalo": sso.test and id.zalo.me are this server (see --host-resolver-rules).
  '/sso': `<h1>Sign in to Acme</h1><p style="margin-top:160px"><button type="button" id="g">Continue with Google</button></p><p><a id="z" href="http://id.zalo.me:${PORT}/oauth/authorize?app=acme">Đăng nhập bằng Zalo</a></p><p><a href="#" id="f">Follow us on Facebook</a></p>
    <script>document.getElementById('g').addEventListener('click', () => { document.body.dataset.clicked = 'google'; window.open('/popup-close', 'google', 'width=420,height=520'); });</script>`,
  '/popup-close': `<p>Signing in…</p><script>setTimeout(() => window.close(), 300)</script>`,
  '/oauth/authorize': `<h1>Chọn tài khoản</h1><div role="button" tabindex="0" data-email="me@zalo.test" onclick="location.href='http://sso.test:${PORT}/welcome'">Me<br>me@zalo.test</div>`,
  '/frame': `<p>Trang chứa khung của site khác</p><iframe src="http://127.0.0.1:${PORT}/login" width="400" height="200"></iframe>`,
};

/** What forms on the test site were sent with: { path, form }. */
const posts = [];
/** The test site's passkey side: checks every registration and sign-in with a WebAuthn library. */
const rp = relyingParty({ origin: `http://localhost:${PORT}`, rpID: 'localhost' });

(async () => {
  PAGES['/qr'] = `<h1>Bật xác thực hai bước</h1><img alt="qr" src="${await QRCode.toDataURL('otpauth://totp/Local%20site:alice%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Local%20site', { width: 260, margin: 4 })}">`;
  const server = http
    .createServer(async (req, res) => {
      if (await rp.handle(req, res)) return;
      const body = PAGES[req.url.split('?')[0]];
      if (req.method === 'POST') {
        let sent = '';
        for await (const chunk of req) sent += chunk;
        posts.push({ path: req.url, form: Object.fromEntries(new URLSearchParams(sent)) });
      }
      res.writeHead(body ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>test</title>${body ?? 'not found'}`);
    })
    .listen(PORT);

  // KaiPass Desktop's native messaging host, as the desktop app registers it, with a stand-in
  // `claude` command. Chromium looks for hosts in the profile's NativeMessagingHosts folder.
  const profile = mkdtempSync(join(tmpdir(), 'kaipass-ext-'));
  const claudeDir = mkdtempSync(join(tmpdir(), 'kaipass-fake-claude-'));
  const claudeLog = join(claudeDir, 'calls.jsonl');
  const claudeReply = join(claudeDir, 'reply.json');
  const electron = (() => {
    try {
      return require(join(__dirname, '..', 'desktop', 'node_modules', 'electron'));
    } catch {
      return process.execPath;
    }
  })();
  const launcher = join(claudeDir, 'kaipass-host');
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileSync(
    launcher,
    `#!/bin/sh\nexport KAIPASS_CLAUDE_BIN=${q(join(__dirname, 'fake-claude.cjs'))} FAKE_CLAUDE_LOG=${q(claudeLog)} FAKE_CLAUDE_REPLY=${q(claudeReply)} FAKE_CLAUDE_LOGGED_IN=1 ELECTRON_RUN_AS_NODE=1\nexec ${q(electron)} ${q(join(__dirname, '..', 'desktop', 'host.cjs'))} "$@"\n`,
    { mode: 0o755 },
  );
  mkdirSync(join(profile, 'NativeMessagingHosts'));
  writeFileSync(
    join(profile, 'NativeMessagingHosts', 'io.github.thanhkaiba.kaipass.json'),
    JSON.stringify({ name: 'io.github.thanhkaiba.kaipass', description: 'test', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${EXT_ID}/`] }),
  );

  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 400, height: 600 },
    deviceScaleFactor: Number(process.env.SHOT_SCALE || 1),
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--host-resolver-rules=MAP sso.test 127.0.0.1, MAP id.zalo.me 127.0.0.1'],
  });
  try {
    const site = await ctx.newPage();
    await site.setViewportSize({ width: 900, height: 500 });
    await site.goto(`http://localhost:${PORT}/login`);

    const ext = await ctx.newPage();
    const problems = [];
    ext.on('pageerror', (e) => problems.push(e.message));
    ext.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    ext.on('dialog', (d) => d.accept());
    await ext.goto(`chrome-extension://${EXT_ID}/index.html?popup`);
    check('extension tải được với ID cố định', (await ext.title()) === 'KaiPass');
    const tabId = await ext.evaluate(async (port) => (await chrome.tabs.query({ url: `http://localhost:${port}/*` }))[0].id, PORT);
    const popupUrl = `chrome-extension://${EXT_ID}/index.html?popup&tab=${tabId}`;
    /** Opens the popup on its list, as if it had not been used for a while (see the "reopening" checks for the rest). */
    const openPopup = async () => {
      await ext.evaluate(() => chrome.storage.session.remove('kaipass.view')).catch(() => {});
      await ext.goto(popupUrl);
      await ext.getByTestId('suggestions').or(ext.getByLabel('Master password')).first().waitFor();
    };
    const fillFromPopup = async (label = 'Điền Local site') => {
      await openPopup();
      await ext.getByRole('button', { name: label }).click();
      await ext.locator('.toast').waitFor();
      return ext.locator('.toast').textContent();
    };

    // Create a vault inside the extension and save one login for the test site.
    await ext.goto(popupUrl);
    await ext.getByRole('button', { name: /Chỉ lưu trên thiết bị này/ }).click();
    await ext.getByLabel('Master password', { exact: true }).fill(PW);
    await ext.getByLabel('Nhập lại').fill(PW);
    await ext.getByRole('button', { name: 'Tạo vault' }).click();
    await ext.getByTestId('suggestions').waitFor();
    check('popup nhận ra trang đang mở', (await ext.getByTestId('suggestions').textContent()).includes('localhost'));
    check('chưa lưu gì thì không gợi ý', (await ext.getByTestId('suggestions').textContent()).includes('Chưa có đăng nhập'));

    await ext.getByRole('button', { name: 'Thêm', exact: true }).click();
    await ext.getByRole('menuitem', { name: 'Đăng nhập' }).click();
    await ext.getByLabel('Tên', { exact: true }).fill('Local site');
    await ext.getByLabel('Tên đăng nhập').fill('alice@example.com');
    await ext.getByLabel('Mật khẩu', { exact: true }).fill('s3cret-pw');
    await ext.getByLabel('Địa chỉ web', { exact: true }).fill(`http://localhost:${PORT}/login`);
    await ext.getByLabel(/Mã bí mật OTP/).fill(SECRET_B32);
    await ext.getByRole('button', { name: 'Lưu' }).click();
    await ext.getByRole('button', { name: 'Điền vào trang' }).waitFor();
    check('mục khớp trang có nút "Điền vào trang"', true);
    if (shots) await ext.screenshot({ path: join(shots, 'ext-item.png') });

    // A PDF opens in the viewer inside the extension (its CSP must allow blob: frames).
    const pdfPath = join(mkdtempSync(join(tmpdir(), 'kaipass-pdf-')), 'giay-to.pdf');
    require('node:fs').writeFileSync(pdfPath, '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    await ext.evaluate(() => {
      window.__csp = [];
      document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    await ext.getByTestId('attach-input').setInputFiles(pdfPath);
    await ext.getByRole('button', { name: 'giay-to.pdf', exact: true }).click();
    await ext.getByTestId('viewer-pdf').waitFor();
    await ext.waitForTimeout(500);
    const csp = await ext.evaluate(() => window.__csp);
    check('extension mở được PDF đính kèm (không bị CSP chặn)', csp.length === 0, csp.join(' | '));
    await ext.getByRole('button', { name: 'Đóng' }).click();

    // Scanning the QR code shown in the page (the 2FA set-up screen of a site).
    await site.goto(`http://localhost:${PORT}/qr`);
    await site.bringToFront();
    // A fresh window on the list (the other popup is still showing the item just saved).
    await ext.evaluate(() => chrome.storage.session.remove('kaipass.view'));
    const scanWin = await (async () => {
      const [w] = await Promise.all([
        ctx.waitForEvent('page'),
        ext.evaluate((url) => chrome.windows.create({ url, type: 'popup', width: 420, height: 640, focused: false }), popupUrl),
      ]);
      return w;
    })();
    await scanWin.getByTestId('suggestions').waitFor();
    await scanWin.getByRole('button', { name: 'Thêm', exact: true }).click();
    await scanWin.getByRole('menuitem', { name: 'Quét mã QR (OTP)…' }).click();
    await scanWin.getByRole('button', { name: /Quét trên trang đang mở/ }).click();
    await scanWin.getByLabel('Tên', { exact: true }).waitFor({ timeout: 10000 });
    check('extension: quét mã QR hiện trên trang đang mở', (await scanWin.getByLabel('Tên', { exact: true }).inputValue()) === 'Local site' && (await scanWin.getByLabel('Địa chỉ web', { exact: true }).inputValue()) === 'https://localhost');
    if (shots) await scanWin.screenshot({ path: join(shots, 'ext-qr.png') });
    await scanWin.close();
    await site.goto(`http://localhost:${PORT}/login`);

    // Reopening the popup must not ask for the master password again.
    await openPopup();
    check('mở lại popup không phải nhập lại master password', await ext.getByTestId('suggestions').isVisible());
    check('popup gợi ý đúng đăng nhập của trang', await ext.getByRole('button', { name: 'Điền Local site' }).isVisible());
    if (shots) await ext.screenshot({ path: join(shots, 'ext-popup.png') });

    // Plain login form: username and password, OTP has nowhere to go yet.
    const toast = await fillFromPopup();
    check('điền tên đăng nhập', (await site.locator('[name=email]').inputValue()) === 'alice@example.com');
    check('điền mật khẩu', (await site.locator('[name=pass]').inputValue()) === 's3cret-pw');
    check('trang chưa có ô OTP thì báo cho người dùng', /OTP/.test(toast), toast);
    if (shots) await site.screenshot({ path: join(shots, 'ext-filled.png') });

    // Forms driven by JavaScript frameworks only notice real input events.
    await site.goto(`http://localhost:${PORT}/react`);
    await fillFromPopup();
    const seen = await site.locator('#out').evaluate((el) => ({ ...el.dataset }));
    check('trang dùng JavaScript nhận được giá trị đã điền', seen.u === 'alice@example.com' && seen.p === 's3cret-pw', JSON.stringify(seen));

    // Sign-up forms: do not put the saved password into "new password" boxes or the search box.
    await site.goto(`http://localhost:${PORT}/signup`);
    await fillFromPopup();
    check('không điền mật khẩu cũ vào ô "mật khẩu mới"', (await site.locator('[name=new]').inputValue()) === '' && (await site.locator('[name=confirm]').inputValue()) === '');
    check('không điền vào ô tìm kiếm', (await site.locator('[name=search]').inputValue()) === '');

    // Username-first login (Google style).
    await site.goto(`http://localhost:${PORT}/user-first`);
    await fillFromPopup();
    check('đăng nhập hai bước: điền tên đăng nhập ở bước đầu', (await site.locator('[name=identifier]').inputValue()) === 'alice@example.com');

    // One-time code step.
    await site.goto(`http://localhost:${PORT}/otp`);
    await fillFromPopup();
    const filledCode = await site.locator('[name=code]').inputValue();
    check('điền mã OTP vào ô nhập mã', codes().includes(filledCode), filledCode);

    await site.goto(`http://localhost:${PORT}/digits`);
    await fillFromPopup();
    const digits = (await site.locator('.d').evaluateAll((els) => els.map((e) => e.value))).join('');
    check('điền mã OTP vào dạng 6 ô rời', codes().includes(digits), digits);

    // Hidden decoy fields must be skipped.
    await site.goto(`http://localhost:${PORT}/hidden`);
    await fillFromPopup();
    check('bỏ qua ô ẩn, điền ô đang hiển thị', (await site.locator('[name=password]').inputValue()) === 's3cret-pw' && (await site.locator('[name=pass]').inputValue()) === '' && (await site.locator('[name=user]').inputValue()) === 'alice@example.com');

    // A frame from another site embedded in the page must not receive the password.
    await site.goto(`http://localhost:${PORT}/frame`);
    const frameToast = await fillFromPopup();
    const inFrame = await site.frameLocator('iframe').locator('[name=pass]').inputValue();
    check('không điền vào khung của site khác', inFrame === '' && /Không tìm thấy/.test(frameToast), `${inFrame} / ${frameToast}`);

    // A different site gets no suggestion.
    await site.goto(`http://127.0.0.1:${PORT}/login`);
    await openPopup();
    check('site khác không được gợi ý đăng nhập này', (await ext.getByTestId('suggestions').textContent()).includes('Chưa có đăng nhập'));

    // ---- reopening the popup: back where it was left ----
    await site.goto(`http://localhost:${PORT}/login`);
    await openPopup();
    await ext.locator('.item', { hasText: 'Local site' }).first().click();
    await ext.locator('.detail-title h2', { hasText: 'Local site' }).waitFor();
    await ext.goto(popupUrl); // Chrome closes the popup when the user clicks elsewhere; this is it opening again
    await ext.locator('.detail-title h2', { hasText: 'Local site' }).waitFor({ timeout: 5000 }).then(
      () => check('mở lại popup: hiện lại mục đang xem', true),
      () => check('mở lại popup: hiện lại mục đang xem', false),
    );
    await ext.getByRole('button', { name: 'Sửa' }).click();
    await ext.getByLabel('Tên', { exact: true }).fill('Local site (đang sửa)');
    await ext.getByLabel('Ghi chú').fill('gõ dở');
    await ext.goto(popupUrl);
    await ext.getByLabel('Tên', { exact: true }).waitFor({ timeout: 5000 }).catch(() => {});
    check('mở lại popup khi đang sửa dở: giữ nguyên chữ đã gõ', (await ext.getByLabel('Tên', { exact: true }).inputValue().catch(() => '')) === 'Local site (đang sửa)' && (await ext.getByLabel('Ghi chú').inputValue().catch(() => '')) === 'gõ dở');
    await ext.getByRole('button', { name: 'Huỷ' }).click();
    await ext.goto(popupUrl);
    await ext.locator('.detail-title h2', { hasText: 'Local site' }).waitFor({ timeout: 5000 });
    check('huỷ sửa rồi mở lại: về mục đó, không còn bản nháp', (await ext.getByLabel('Ghi chú').count()) === 0 && (await ext.locator('.detail-title h2').textContent()) === 'Local site');
    const otherTab = await ext.evaluate(async () => (await chrome.tabs.create({ url: 'about:blank', active: false })).id);
    await ext.goto(`chrome-extension://${EXT_ID}/index.html?popup&tab=${otherTab}`);
    await ext.locator('.items').waitFor();
    check('mở popup ở tab khác: về danh sách', await ext.locator('.items').isVisible() && !(await ext.locator('.detail-title').isVisible()));
    await ext.evaluate((id) => chrome.tabs.remove(id), otherTab);
    await ext.goto(popupUrl);
    await ext.locator('.item', { hasText: 'Local site' }).first().click();
    await ext.locator('.detail-title h2', { hasText: 'Local site' }).waitFor();
    await ext.getByRole('button', { name: 'Quay lại danh sách' }).click();
    check('có lưu chỗ đang xem trong bộ nhớ của trình duyệt', (await ext.evaluate(async () => Object.keys(await chrome.storage.session.get('kaipass.view')).length)) === 1);
    await ext.getByRole('button', { name: 'Khoá' }).click();
    await ext.getByLabel('Master password').waitFor();
    check('khoá vault thì quên luôn chỗ đang xem', (await ext.evaluate(async () => Object.keys(await chrome.storage.session.get('kaipass.view')).length)) === 0);
    await ext.getByLabel('Master password').fill(PW);
    await ext.getByRole('button', { name: 'Mở khoá', exact: true }).click();
    await ext.getByTestId('suggestions').waitFor();

    // ---- in-page suggestions (content script) ----
    // These checks read what was filled, so the form must stay put: auto sign-in has its own section below.
    const setAutoSubmit = (on) => ext.evaluate((v) => chrome.storage.local.set({ 'kaipass.inline': { icon: true, toast: true, autoSubmit: v } }), on);
    await setAutoSubmit(false);
    const ui = site.locator('kaipass-ui');
    await site.goto(`http://localhost:${PORT}/login`);
    await ui.locator('.toast').waitFor({ state: 'visible', timeout: 10000 });
    const card = await ui.locator('.toast').boundingBox();
    check('thẻ gợi ý hiện phía trên, né sang góc khi sẽ che ô nhập của trang', (await ui.locator('.toast').textContent()).includes('Local site') && card.y < 30 && card.x + card.width > 880, JSON.stringify(card));
    await site.goto(`http://localhost:${PORT}/low`);
    await ui.locator('.toast').waitFor({ state: 'visible', timeout: 10000 });
    const centred = await ui.locator('.toast').boundingBox();
    check('trang có form ở dưới: thẻ gợi ý nằm giữa phía trên', Math.abs(centred.x + centred.width / 2 - 450) < 3 && centred.y < 30, JSON.stringify(centred));
    await site.goto(`http://localhost:${PORT}/login`);
    await ui.locator('.toast').waitFor({ state: 'visible', timeout: 10000 });
    if (shots) await site.screenshot({ path: join(shots, 'inline-toast.png') });
    await ui.locator('.toast .row').first().click();
    await site.waitForFunction(() => document.querySelector('[name=pass]').value !== '');
    check('bấm vào thẻ gợi ý là điền tên đăng nhập và mật khẩu', (await site.locator('[name=email]').inputValue()) === 'alice@example.com' && (await site.locator('[name=pass]').inputValue()) === 's3cret-pw');
    check('thẻ gợi ý tự ẩn sau khi điền', !(await ui.locator('.toast').isVisible()));

    await site.goto(`http://localhost:${PORT}/login`);
    await site.locator('[name=email]').click();
    await ui.locator('.badge').waitFor({ state: 'visible' });
    check('ô đăng nhập có biểu tượng KaiPass', true);
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    check('bấm vào ô hiện danh sách tài khoản', (await ui.locator('.panel').textContent()).includes('alice@example.com'));
    if (shots) await site.screenshot({ path: join(shots, 'inline-panel.png') });
    await ui.locator('.panel .row').first().click();
    await site.waitForFunction(() => document.querySelector('[name=pass]').value !== '');
    check('chọn trong danh sách là điền vào form', (await site.locator('[name=pass]').inputValue()) === 's3cret-pw');

    // The browser's own password list opens below a field, so ours opens above when it can.
    await site.goto(`http://localhost:${PORT}/low`);
    await site.locator('[name=email]').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    const fieldBox = await site.locator('[name=email]').boundingBox();
    const panelBox = await ui.locator('.panel').boundingBox();
    check('danh sách KaiPass mở phía trên ô nhập (không bị danh sách của Chrome che)', panelBox.y + panelBox.height <= fieldBox.y, `${panelBox.y + panelBox.height} vs ${fieldBox.y}`);

    await site.goto(`http://localhost:${PORT}/otp`);
    await site.locator('[name=code]').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    await ui.locator('.panel .row').first().click();
    await site.waitForFunction(() => document.querySelector('[name=code]').value.length === 6);
    check('ô OTP: chọn tài khoản là điền mã OTP', codes().includes(await site.locator('[name=code]').inputValue()));

    // A script on the page cannot trigger a fill by faking a click.
    await site.goto(`http://localhost:${PORT}/login`);
    await ui.locator('.toast').waitFor({ state: 'visible' });
    await site.evaluate(() => document.querySelector('kaipass-ui').shadowRoot.querySelector('.toast .row').click());
    await site.waitForTimeout(500);
    check('click giả từ script của trang không làm điền', (await site.locator('[name=pass]').inputValue()) === '');

    // Another site, and a frame from another site, get nothing.
    await site.goto(`http://127.0.0.1:${PORT}/login`);
    await site.waitForTimeout(800);
    check('site khác không hiện thẻ gợi ý', !(await ui.locator('.toast').isVisible().catch(() => false)));
    await site.locator('[name=email]').click();
    await ui.locator('.panel').waitFor({ state: 'hidden' });
    await ui.locator('.badge').click();
    await ui.locator('.panel .note').waitFor({ state: 'visible' });
    check('site khác: danh sách báo chưa có đăng nhập', (await ui.locator('.panel').textContent()).includes('Chưa có đăng nhập'));
    await site.goto(`http://localhost:${PORT}/frame`);
    const frame = site.frameLocator('iframe');
    await frame.locator('[name=pass]').click();
    await frame.locator('kaipass-ui .badge').waitFor({ state: 'visible' });
    await frame.locator('kaipass-ui .badge').click();
    await frame.locator('kaipass-ui .panel .note').waitFor({ state: 'visible' });
    check('khung của site khác trong trang không được gợi ý', (await frame.locator('kaipass-ui .panel').textContent()).includes('Chưa có đăng nhập'));

    // ---- offering to save logins typed into pages ----
    const fillIndex = () => ext.evaluate(async () => (await chrome.storage.session.get('kaipass.fill'))['kaipass.fill'] ?? []);
    const waitIndex = async (ok) => {
      for (let i = 0; i < 100; i++) {
        if (ok(await fillIndex())) return;
        await site.waitForTimeout(100);
      }
      throw new Error('fill index never reached the expected state');
    };
    const saveCard = ui.locator('.save');
    /** The account name as the save card shows it (an editable box). */
    const savedName = () => saveCard.getByRole('textbox', { name: 'Tên đăng nhập' }).inputValue();
    const signIn = async (origin, user, pass) => {
      await site.goto(`${origin}/signin`);
      await site.locator('[name=email]').fill(user);
      await site.locator('[name=password]').fill(pass);
      await site.getByRole('button', { name: 'Sign in' }).click();
      await site.waitForURL(/\/welcome$/);
    };
    const ip = `http://127.0.0.1:${PORT}`;
    /** Picks bob from the suggestion card on the one-page sign-in form and waits for the result page. */
    const signInByCard = async () => {
      await site.goto(`${ip}/signin`);
      await ui.locator('.toast .row', { hasText: 'bob' }).first().click();
      await site.waitForURL(/\/welcome$/, { timeout: 15000 });
    };

    await signIn(ip, 'bob', 'pw-bob-1');
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('đăng nhập bằng tài khoản mới: hỏi lưu ở trang kế tiếp', (await saveCard.textContent()).includes('Lưu đăng nhập') && (await savedName()) === 'bob');
    check('thẻ hỏi lưu không hiện mật khẩu', !(await saveCard.textContent()).includes('pw-bob-1'));
    if (shots) await site.screenshot({ path: join(shots, 'save-card.png') });
    await saveCard.getByRole('button', { name: 'Lưu', exact: true }).click();
    await waitIndex((list) => list.some((e) => e.username === 'bob'));
    const bob = (await fillIndex()).filter((e) => e.hosts.includes('127.0.0.1'));
    check('bấm Lưu: tài khoản vào vault với đúng tên miền', bob.length === 1 && bob[0].password === 'pw-bob-1' && bob[0].title === '127.0.0.1', JSON.stringify(bob.map((e) => e.title)));
    await ext.locator('.item-title', { hasText: '127.0.0.1' }).first().waitFor({ timeout: 10000 });
    check('cửa sổ KaiPass đang mở tự thấy mục vừa lưu', true);

    await signIn(ip, 'bob', 'pw-bob-1');
    await site.waitForTimeout(1500);
    check('đăng nhập lại bằng tài khoản đã lưu: không hỏi', !(await saveCard.isVisible()));

    await signIn(ip, 'bob', 'pw-bob-2');
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('đổi mật khẩu: hỏi cập nhật', (await saveCard.textContent()).includes('Cập nhật mật khẩu'));
    await saveCard.getByRole('button', { name: 'Cập nhật' }).click();
    await waitIndex((list) => list.some((e) => e.password === 'pw-bob-2'));
    const bob2 = (await fillIndex()).filter((e) => e.hosts.includes('127.0.0.1'));
    check('cập nhật mật khẩu, không tạo mục trùng', bob2.length === 1 && bob2[0].password === 'pw-bob-2');

    // ---- "Sign in with Google / Zalo…": remembered without a password ----
    const sso = `http://sso.test:${PORT}`;
    await site.goto(`${sso}/sso`);
    await site.locator('#z').click();
    await site.waitForURL(/id\.zalo\.me.*\/oauth\/authorize/);
    await site.getByText('me@zalo.test').click();
    await site.waitForURL(/sso\.test.*\/welcome$/);
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    const zaloName = saveCard.getByRole('textbox', { name: 'Tài khoản Zalo' });
    check(
      'bấm "Đăng nhập bằng Zalo" (chuyển trang): về lại thì hỏi ghi nhớ, đúng tài khoản đã chọn',
      (await saveCard.textContent()).includes('đăng nhập bằng Zalo') && (await zaloName.inputValue()) === 'me@zalo.test' && !(await saveCard.textContent()).includes('•'),
      `${await saveCard.textContent()} / ${await zaloName.inputValue()}`,
    );
    if (shots) await site.screenshot({ path: join(shots, 'sso-save.png') });
    await saveCard.getByRole('button', { name: 'Lưu', exact: true }).click();
    await waitIndex((list) => list.some((e) => e.sso === 'zalo'));
    const zalo = (await fillIndex()).filter((e) => e.sso === 'zalo');
    check('lưu: mục "Đăng nhập bằng Zalo" không có mật khẩu, đúng trang', zalo.length === 1 && zalo[0].password === '' && zalo[0].username === 'me@zalo.test' && zalo[0].hosts.includes('sso.test'), JSON.stringify(zalo));

    await site.goto(`${sso}/sso`);
    await site.locator('#g').click();
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('bấm "Continue with Google" (cửa sổ bật lên): hỏi ghi nhớ', (await saveCard.textContent()).includes('đăng nhập bằng Google'), await saveCard.textContent());
    await saveCard.getByRole('textbox', { name: 'Tài khoản Google' }).fill('me@gmail.test');
    await saveCard.getByRole('button', { name: 'Lưu', exact: true }).click();
    await waitIndex((list) => list.some((e) => e.sso === 'google'));
    const google = (await fillIndex()).filter((e) => e.sso === 'google');
    check('gõ tên tài khoản trong thẻ rồi lưu', google.length === 1 && google[0].username === 'me@gmail.test' && google[0].password === '', JSON.stringify(google));

    await site.goto(`${sso}/sso`);
    await site.evaluate(() => delete document.body.dataset.clicked);
    await ui.locator('.toast').waitFor({ state: 'visible', timeout: 10000 });
    const ssoToast = await ui.locator('.toast').textContent();
    check('trang chỉ có nút Google/Zalo vẫn hiện thẻ gợi ý, ghi rõ cách đăng nhập', ssoToast.includes('Google · me@gmail.test') && ssoToast.includes('Zalo · me@zalo.test'), ssoToast);
    if (shots) await site.screenshot({ path: join(shots, 'sso-suggest.png') });
    await site.locator('#f').click();
    await site.waitForTimeout(2500);
    check('bấm "Follow us on Facebook" không bị coi là đăng nhập', !(await saveCard.isVisible()));
    await ui.locator('.toast .row', { hasText: 'Google' }).click();
    await site.waitForFunction(() => document.body.dataset.clicked === 'google', null, { timeout: 5000 }).catch(() => {});
    check('chọn mục Google: KaiPass bấm nút Google của trang', (await site.evaluate(() => document.body.dataset.clicked)) === 'google');
    check('chọn mục Google: nhắc chọn đúng tài khoản', ((await ui.locator('.hint').textContent()) ?? '').includes('me@gmail.test'), await ui.locator('.hint').textContent());
    await site.waitForTimeout(2500);
    check('đã lưu rồi thì không hỏi lại', !(await saveCard.isVisible()));
    await site.bringToFront();

    await ext.getByText('Zalo · me@zalo.test').first().click();
    await ext.getByTestId('sign-in-with').waitFor({ timeout: 5000 });
    check('xem mục: ghi "Đăng nhập bằng Zalo" và tài khoản', (await ext.getByTestId('sign-in-with').textContent()).includes('Đăng nhập bằng Zalo') && (await ext.getByText('Tài khoản Zalo').count()) > 0);
    const back = ext.getByRole('button', { name: 'Quay lại danh sách' });
    if (await back.isVisible()) await back.click();

    // ---- a strong password suggested wherever a new one is asked for ----
    await site.goto(`${ip}/register`);
    await site.locator('[name=email]').fill('dave@example.com');
    await site.locator('[name=password]').click();
    await ui.locator('.panel .gen').waitFor({ state: 'visible', timeout: 10000 });
    const first = await ui.locator('.panel .gen .pw').textContent();
    check('ô mật khẩu mới: gợi ý mật khẩu mạnh 20 ký tự', first.length === 20 && /[A-Z]/.test(first) && /[a-z]/.test(first) && /[0-9]/.test(first), first);
    if (shots) await site.screenshot({ path: join(shots, 'inline-generate.png') });
    await ui.locator('.panel .again').click();
    const strong = await ui.locator('.panel .gen .pw').textContent();
    check('bấm ↻ ra mật khẩu khác', strong !== first && strong.length === 20);
    await ui.locator('.panel .wide').click();
    check('điền vào cả ô mật khẩu và ô nhập lại', (await site.locator('[name=password]').inputValue()) === strong && (await site.locator('[name=password_confirm]').inputValue()) === strong);
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('hỏi lưu ngay khi dùng mật khẩu vừa tạo', (await savedName()) === 'dave@example.com' && !(await saveCard.textContent()).includes(strong));
    await saveCard.getByRole('button', { name: 'Lưu', exact: true }).click();
    await waitIndex((list) => list.some((e) => e.username === 'dave@example.com'));
    check('mật khẩu vừa tạo nằm trong vault', (await fillIndex()).find((e) => e.username === 'dave@example.com').password === strong);
    await site.getByRole('button', { name: 'Create account' }).click();
    await site.waitForURL(/\/welcome$/);
    await site.waitForTimeout(1500);
    check('gửi form sau đó không hỏi lưu lần nữa, không tạo mục trùng', !(await saveCard.isVisible()) && (await fillIndex()).filter((e) => e.password === strong).length === 1);

    await site.goto(`${ip}/change`);
    await site.locator('[name=current]').fill('pw-bob-2');
    await site.locator('[name=newpw]').click();
    await ui.locator('.panel .gen').waitFor({ state: 'visible', timeout: 10000 });
    const changed = await ui.locator('.panel .gen .pw').textContent();
    await ui.locator('.panel .wide').click();
    check('form đổi mật khẩu: chỉ điền ô mới và ô nhập lại, giữ nguyên ô mật khẩu cũ', (await site.locator('[name=current]').inputValue()) === 'pw-bob-2' && (await site.locator('[name=newpw]').inputValue()) === changed && (await site.locator('[name=again]').inputValue()) === changed);
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    await saveCard.getByRole('button', { name: 'Để sau' }).click();

    await site.goto(`${ip}/signin`);
    await site.locator('[name=password]').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible', timeout: 10000 });
    check('ô mật khẩu đăng nhập thường: hiện tài khoản đã lưu, không gợi ý tạo mới', (await ui.locator('.panel .gen').count()) === 0);

    // ---- passkeys: the site's own WebAuthn calls, answered by KaiPass ----
    const pk = ui.locator('.pk');
    const outText = async (want) => {
      await site.waitForFunction((w) => document.getElementById('out').textContent.includes(w), want, { timeout: 15000 }).catch(() => {});
      return site.locator('#out').textContent();
    };
    const pkIndex = () => ext.evaluate(async () => (await chrome.storage.session.get('kaipass.pk'))['kaipass.pk'] ?? []);
    await site.goto(`http://localhost:${PORT}/passkey`);
    await site.locator('#create').click();
    await pk.getByRole('button', { name: 'Lưu passkey' }).waitFor({ state: 'visible', timeout: 10000 });
    check('trang đòi tạo passkey: KaiPass hỏi lưu, ghi rõ tài khoản', (await pk.textContent()).includes('Lưu passkey vào KaiPass?') && (await pk.textContent()).includes('alice@example.com'));
    if (shots) await site.screenshot({ path: join(shots, 'passkey-save.png') });
    await pk.getByRole('button', { name: 'Lưu passkey' }).click();
    const reg = JSON.parse(await outText('registered'));
    check('passkey KaiPass tạo được máy chủ WebAuthn thật chấp nhận', reg.registered === true && reg.userVerified === true && reg.backedUp === true, JSON.stringify(reg));
    check('trang nhận đúng kiểu đối tượng của trình duyệt', reg.isPublicKeyCredential && reg.isAttestation && reg.json === 'string');
    await waitIndex(() => true);
    let kept = await pkIndex();
    check('passkey nằm trong vault, gắn vào đăng nhập đã lưu của trang đó', kept.length === 1 && kept[0].title === 'Local site' && kept[0].passkey.rpId === 'localhost' && kept[0].passkey.privateKeyPem.includes('BEGIN PRIVATE KEY'), JSON.stringify(kept.map((k) => k.title)));

    await site.locator('#signin').click();
    await pk.locator('.row').first().waitFor({ state: 'visible', timeout: 10000 });
    check('trang đòi đăng nhập bằng passkey: KaiPass đưa passkey ra', (await pk.textContent()).includes('Đăng nhập bằng passkey') && (await pk.textContent()).includes('alice@example.com'));
    if (shots) await site.screenshot({ path: join(shots, 'passkey-signin.png') });
    await pk.locator('.row').first().click();
    const login = JSON.parse(await outText('signedIn'));
    check('đăng nhập bằng passkey trong KaiPass: máy chủ xác nhận chữ ký', login.signedIn === true && login.user === 'user-1' && login.isAssertion, JSON.stringify(login));

    await site.locator('#quiet').click();
    await pk.locator('.row').first().waitFor({ state: 'visible', timeout: 10000 });
    check('kiểu "passkey tự gợi ý": hiện gợi ý, không có nút chặn trang', (await pk.getByRole('button', { name: 'Dùng thiết bị khác' }).count()) === 0);
    await pk.locator('.row').first().click();
    check('chọn passkey từ gợi ý: đăng nhập được', JSON.parse(await outText('signedIn')).signedIn === true);

    await site.locator('#create').click();
    check('trang đã có passkey này: không tạo trùng, báo đúng lỗi chuẩn', (await outText('error')) === 'error: InvalidStateError' && (await pkIndex()).length === 1);

    // Closing the card refuses the request, like cancelling the browser's own dialog.
    await site.locator('#signin').click();
    await pk.locator('.row').first().waitFor({ state: 'visible', timeout: 10000 });
    await pk.getByRole('button', { name: 'Đóng' }).click();
    check('đóng thẻ passkey: trang nhận lỗi "không được phép"', (await outText('error')) === 'error: NotAllowedError');

    // The passkey shows on the item in KaiPass itself.
    await openPopup();
    await ext.locator('.item', { hasText: 'Local site' }).first().click();
    check('mục trong KaiPass hiện passkey', (await ext.getByTestId('passkey-row').textContent()).includes('localhost'));
    await ext.getByRole('button', { name: 'Quay lại danh sách' }).click();

    // Locked: KaiPass knows the site has a passkey, asks to unlock, then carries on.
    await ext.getByRole('button', { name: 'Khoá' }).first().click();
    await ext.getByLabel('Master password').waitFor();
    await site.reload();
    await site.locator('#signin').click();
    await pk.getByRole('button', { name: 'Mở khoá' }).waitFor({ state: 'visible', timeout: 10000 });
    check('đang khoá mà trang đòi passkey: báo có passkey, cho mở khoá', (await pk.textContent()).includes('đang khoá'));
    const [unlockWin] = await Promise.all([ctx.waitForEvent('page'), pk.getByRole('button', { name: 'Mở khoá' }).click()]);
    await unlockWin.getByLabel('Master password').fill(PW);
    await Promise.all([unlockWin.waitForEvent('close', { timeout: 15000 }), unlockWin.getByRole('button', { name: 'Mở khoá', exact: true }).click()]);
    await pk.locator('.row').first().waitFor({ state: 'visible', timeout: 10000 });
    await pk.locator('.row').first().click();
    check('mở khoá xong: chọn passkey và đăng nhập được, không cần bấm lại trên trang', JSON.parse(await outText('signedIn')).signedIn === true);

    // Turned off, or "another device": the browser's own passkey handling runs (a virtual
    // authenticator stands in for the computer's).
    const cdp = await ctx.newCDPSession(site);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    rp.credentials.clear();
    await site.locator('#create').click();
    await pk.getByRole('button', { name: 'Dùng thiết bị khác' }).click();
    const viaBrowser = JSON.parse(await outText('registered'));
    check('"Dùng thiết bị khác": trình duyệt tự xử lý, KaiPass không lưu gì thêm', viaBrowser.registered === true && (await pkIndex()).length === 1, JSON.stringify(viaBrowser));
    await ext.evaluate(() => chrome.storage.local.set({ 'kaipass.inline': { icon: true, toast: true, autoSubmit: false, passkeys: false } }));
    await site.reload();
    await site.locator('#signin').click();
    const off = JSON.parse(await outText('signedIn'));
    check('tắt passkey trong Cài đặt: KaiPass không chen vào', off.signedIn === true && !(await pk.isVisible()), JSON.stringify(off));
    await cdp.send('WebAuthn.disable');
    await ext.evaluate(() => chrome.storage.local.remove('kaipass.inline'));
    await ext.goto(popupUrl);
    await ext.getByTestId('suggestions').waitFor();

    // A code box on a site whose saved logins have no authenticator secret: say that, not "locked".
    await site.goto(`${ip}/otp`);
    await site.locator('[name=code]').click();
    await ui.locator('.panel .note').waitFor({ state: 'visible', timeout: 10000 });
    check('ô mã OTP, tài khoản chưa có mã trong KaiPass: nói rõ điều đó', (await ui.locator('.panel .note').textContent()).includes('chưa có mã OTP') && !(await ui.locator('.panel').textContent()).includes('đang khoá'), await ui.locator('.panel').textContent());

    // ---- pick a login once: KaiPass signs in and carries on through password and OTP ----
    await setAutoSubmit(true);
    posts.length = 0;
    await site.goto(`http://localhost:${PORT}/flow-user`);
    await ui.locator('.toast .row').first().waitFor({ state: 'visible', timeout: 10000 });
    await ui.locator('.toast .row', { hasText: 'Local site' }).click();
    await site.waitForURL(/\/flow-done$/, { timeout: 15000 });
    const sent = Object.fromEntries(posts.map((p) => [p.path, p.form]));
    check('chọn gợi ý: tự điền tên đăng nhập và bấm Next', sent['/flow-pass']?.identifier === 'alice@example.com', JSON.stringify(posts));
    check('bước mật khẩu: tự điền và bấm Sign in (không bấm nhầm nút hiện mật khẩu)', sent['/flow-otp']?.password === 's3cret-pw');
    check('bước OTP: tự điền mã hiện tại và xác nhận', codes().includes(sent['/flow-done']?.code), sent['/flow-done']?.code);
    check('cả ba bước chỉ gửi mỗi form một lần', posts.length === 3);

    // A rejected password must not be sent again by itself: the site shows the password page again.
    posts.length = 0;
    await site.goto(`http://localhost:${PORT}/flow-pass`);
    await ui.locator('.toast').waitFor({ state: 'visible', timeout: 10000 });
    await site.waitForTimeout(1200);
    check('trang hỏi lại mật khẩu: không tự gửi lần hai, chỉ hiện gợi ý', posts.length === 0 && (await site.locator('[name=password]').inputValue()) === '');

    // Okta names its password box "credentials.passcode": it still gets the password, not the code.
    posts.length = 0;
    await site.goto(`http://localhost:${PORT}/okta-user`);
    await ui.locator('.toast .row', { hasText: 'Local site' }).click();
    await site.waitForURL(/\/flow-done$/, { timeout: 15000 });
    const okta = Object.fromEntries(posts.map((p) => [p.path, p.form]));
    check('Okta: ô mật khẩu tên "passcode" được điền mật khẩu, không phải mã OTP', okta['/okta-code']?.['credentials.passcode'] === 's3cret-pw', JSON.stringify(posts));
    check('Okta: bước mã OTP vẫn điền mã', codes().includes(okta['/flow-done']?.['credentials.passcode']), JSON.stringify(okta['/flow-done']));
    posts.length = 0;
    await site.goto(`http://localhost:${PORT}/okta-pass`);
    await site.locator('#p').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    check('Okta: bấm vào ô mật khẩu thì danh sách là tài khoản, không phải mã OTP', (await ui.locator('.panel').textContent()).includes('alice@example.com'));

    // One page with username and password: fill both and sign in.
    posts.length = 0;
    await signInByCard();
    check('form có cả tên đăng nhập và mật khẩu: điền rồi tự đăng nhập', posts.length === 1 && posts[0].form.password === 'pw-bob-2' && posts[0].form.email === 'bob');

    // The login used last comes first next time.
    await site.goto(`${ip}/signin`);
    await ui.locator('.toast .row').first().waitFor({ state: 'visible', timeout: 10000 });
    const before = await ui.locator('.toast .row .user').allTextContents();
    check('tài khoản vừa dùng được xếp lên đầu gợi ý', before[0] === 'bob' && before.length >= 2, before.join());
    const other = before[1];
    await ui.locator('.toast .row', { hasText: other }).click();
    await site.waitForURL(/\/welcome$/, { timeout: 15000 });
    await site.goto(`${ip}/signin`);
    await ui.locator('.toast .row').first().waitFor({ state: 'visible', timeout: 10000 });
    check('dùng tài khoản khác thì tài khoản đó lên đầu', (await ui.locator('.toast .row .user').first().textContent()) === other, other);
    await setAutoSubmit(false);

    await site.goto(`${ip}/username-step`);
    await site.locator('[name=identifier]').fill('carol');
    await site.getByRole('button', { name: 'Next' }).click();
    await site.waitForURL(/password-step/);
    await site.locator('[name=password]').fill('pw-carol');
    await site.getByRole('button', { name: 'Sign in' }).click();
    await site.waitForURL(/\/welcome$/);
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('đăng nhập hai bước: nhớ tên đăng nhập ở bước đầu', (await savedName()) === 'carol');
    await saveCard.getByRole('button', { name: 'Không bao giờ cho trang này' }).click();
    await signIn(ip, 'dave', 'pw-dave');
    await site.waitForTimeout(1500);
    check('chọn "Không bao giờ": trang đó không hỏi nữa', !(await saveCard.isVisible()));

    await site.goto(`http://localhost:${PORT}/spa`);
    await site.locator('#u').fill('erin');
    await site.locator('#p').fill('pw-erin');
    await site.locator('#go').click();
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('trang không chuyển (app một trang): vẫn hỏi lưu', (await savedName()) === 'erin');
    await saveCard.getByRole('button', { name: 'Để sau' }).click();
    await site.reload();
    await site.waitForTimeout(1500);
    check('bấm "Để sau": không hỏi lại khi tải lại trang', !(await saveCard.isVisible()));

    // A page that only asks for the password: the account name is typed into the card.
    await ext.evaluate(() => chrome.storage.local.set({ 'kaipass.neverSave': [] }));
    await site.goto(`${ip}/pw-only`);
    await site.locator('[name=password]').fill('pw-frank');
    await site.getByRole('button', { name: 'Unlock' }).click();
    await site.waitForURL(/\/welcome$/);
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('không tìm thấy tên đăng nhập: thẻ hỏi lưu có ô để gõ, con trỏ đặt sẵn ở đó', (await savedName()) === '' && (await saveCard.getByRole('textbox', { name: 'Tên đăng nhập' }).evaluate((i) => i.getRootNode().activeElement === i)));
    await site.evaluate(() => {
      window.__keys = 0;
      document.addEventListener('keydown', () => window.__keys++);
    });
    await site.keyboard.type('frank@example.com');
    if (shots) await site.screenshot({ path: join(shots, 'save-card-name.png') });
    check('gõ trong thẻ: trang không nhận được phím', (await site.evaluate(() => window.__keys)) === 0);
    await site.keyboard.press('Enter');
    await waitIndex((all) => all.some((e) => e.password === 'pw-frank'));
    check('Enter trong thẻ là lưu, với tên vừa gõ', (await fillIndex()).find((e) => e.password === 'pw-frank')?.username === 'frank@example.com');
    await ext.evaluate((h) => chrome.storage.local.set({ 'kaipass.neverSave': [h] }), new URL(ip).hostname);


    // Turning the suggestion card off in settings is respected.
    await ext.evaluate(() => chrome.storage.local.set({ 'kaipass.inline': { icon: true, toast: false } }));
    await site.goto(`http://localhost:${PORT}/login`);
    await site.waitForTimeout(800);
    check('tắt thẻ gợi ý trong Cài đặt thì trang không hiện thẻ', !(await ui.locator('.toast').isVisible().catch(() => false)));
    await ext.evaluate(() => chrome.storage.local.remove('kaipass.inline'));

    // The code goes to the clipboard when the page has no box for it yet.
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://localhost:${PORT}` });
    await site.bringToFront();
    await site.goto(`http://localhost:${PORT}/login`);
    await site.locator('[name=email]').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    await ui.locator('.panel .row').first().click();
    await ui.locator('.hint').waitFor({ state: 'visible' });
    const hintText = (await ui.locator('.hint').textContent()) ?? '';
    check('trang chưa có ô OTP: chép sẵn mã OTP và báo trên trang', codes().includes((hintText.match(/\d{3} ?\d{3}/) ?? [''])[0].replace(' ', '')) && /OTP/.test(hintText), hintText);
    const clip = await site.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    check('mã OTP nằm trong clipboard', codes().includes(clip), clip);

    // Filling a box KaiPass did not recognise: right-click menu, or the keyboard shortcut.
    await site.goto(`http://localhost:${PORT}/odd`);
    await site.waitForTimeout(500);
    check('ô lạ: KaiPass không tự chen vào', !(await ui.locator('.badge').isVisible().catch(() => false)));
    const sendManual = () => ext.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'manualFill' }).catch(() => {}), tabId);
    await site.locator('[name=field1]').click({ button: 'right' });
    await sendManual();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    check('"Điền bằng KaiPass" (chuột phải): hiện danh sách tài khoản của trang', (await ui.locator('.panel').textContent()).includes('alice@example.com'));
    await ui.locator('.panel .row').first().click();
    await site.waitForFunction(() => document.querySelector('[name=field1]').value !== '');
    check('chọn tài khoản: điền tên đăng nhập vào đúng ô đã chọn', (await site.locator('[name=field1]').inputValue()) === 'alice@example.com' && (await site.locator('[name=field2]').inputValue()) === '');
    await site.locator('[name=field2]').focus();
    await sendManual();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    await ui.locator('.panel .row').first().click();
    await site.waitForFunction(() => document.querySelector('[name=field2]').value !== '');
    check('phím tắt: điền vào ô đang đứng', (await site.locator('[name=field2]').inputValue()) === 'alice@example.com');
    check('phím tắt có trong manifest', (await ext.evaluate(async () => (await chrome.commands.getAll()).some((c) => c.name === 'manual-fill'))) === true);

    // Cards and addresses.
    await site.goto(`http://localhost:${PORT}/checkout`);
    await site.locator('[name=ccnum]').click();
    await ui.locator('.badge').waitFor({ state: 'visible' });
    await site.waitForTimeout(400);
    check('form thẻ, chưa có thẻ: chỉ hiện biểu tượng, không tự bật danh sách', !(await ui.locator('.panel').isVisible()));
    await ui.locator('.badge').click();
    await ui.locator('.panel .note').waitFor({ state: 'visible' });
    check('bấm biểu tượng: nói cách thêm thẻ', (await ui.locator('.panel .note').textContent()).includes('Chưa có thẻ'));
    await openPopup();
    await ext.getByRole('button', { name: 'Thêm', exact: true }).click();
    await ext.getByRole('menuitem', { name: 'Thẻ' }).click();
    await ext.getByLabel('Tên', { exact: true }).fill('Visa công ty');
    await ext.getByLabel('Giá trị Chủ thẻ').fill('NGUYEN VAN A');
    await ext.getByLabel('Giá trị Số thẻ').fill('4111 1111 1111 1111');
    await ext.getByLabel('Giá trị Hết hạn').fill('08/29');
    await ext.getByLabel('Giá trị CVV').fill('123');
    await ext.getByRole('button', { name: 'Lưu' }).click();
    await ext.locator('.detail-title h2', { hasText: 'Visa công ty' }).waitFor();
    await ext.getByRole('button', { name: 'Quay lại danh sách' }).click();
    await ext.getByRole('button', { name: 'Thêm', exact: true }).click();
    await ext.getByRole('menuitem', { name: 'Giấy tờ' }).click();
    await ext.getByLabel('Tên', { exact: true }).fill('Nhà riêng');
    await ext.getByLabel('Giá trị Họ tên').fill('Nguyễn Văn A');
    await ext.getByLabel('Giá trị Địa chỉ').fill('1 Lê Lợi, Q1, TP.HCM');
    await ext.getByRole('button', { name: 'Lưu' }).click();
    await ext.locator('.detail-title h2', { hasText: 'Nhà riêng' }).waitFor();
    check('thẻ không đi vào danh sách đăng nhập của trang', !(await ext.evaluate(async () => JSON.stringify(await chrome.storage.session.get('kaipass.fill')))).includes('4111'));
    await site.bringToFront();
    await site.reload();
    await site.locator('[name=ccnum]').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    const cardRow = (await ui.locator('.panel').textContent()) ?? '';
    check('form thẻ: gợi ý thẻ đã lưu, chỉ hiện 4 số cuối', cardRow.includes('Visa công ty') && cardRow.includes('1111') && !cardRow.includes('4111'), cardRow);
    await ui.locator('.panel .row').first().click();
    await site.waitForFunction(() => document.querySelector('[name=ccnum]').value !== '');
    const filled = await site.evaluate(() => Object.fromEntries(['ccname', 'ccnum', 'ccexp', 'cvc'].map((n) => [n, document.querySelector(`[name=${n}]`).value])));
    check('điền đủ chủ thẻ, số thẻ, hạn, CVV', filled.ccname === 'NGUYEN VAN A' && filled.ccnum === '4111111111111111' && filled.ccexp === '08/29' && filled.cvc === '123', JSON.stringify(filled));
    await site.goto(`http://localhost:${PORT}/checkout2`);
    await site.locator('[name=cardnumber]').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    await ui.locator('.panel .row').first().click();
    await site.waitForFunction(() => document.querySelector('[name=cardnumber]').value !== '');
    const card2 = await site.evaluate(() => ({ m: document.querySelector('[name=exp-month]').value, y: document.querySelector('[name=exp-year]').value, cvv: document.querySelector('[name=cvv]').value }));
    check('hạn thẻ dạng hai ô chọn tháng/năm', card2.m === '08' && card2.y === '2029' && card2.cvv === '123', JSON.stringify(card2));
    await site.goto(`http://localhost:${PORT}/shipping`);
    await site.locator('[name=address]').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    check('form địa chỉ: gợi ý địa chỉ đã lưu', (await ui.locator('.panel').textContent()).includes('Nhà riêng'));
    await ui.locator('.panel .row').first().click();
    await site.waitForFunction(() => document.querySelector('[name=address]').value !== '');
    check('điền họ tên và địa chỉ', (await site.locator('[name=fullname]').inputValue()) === 'Nguyễn Văn A' && (await site.locator('[name=address]').inputValue()) === '1 Lê Lợi, Q1, TP.HCM');

    // ---- a card typed into a payment form: offered for saving ----
    const forms = () => ext.evaluate(async () => (await chrome.storage.session.get('kaipass.forms'))['kaipass.forms'] ?? []);
    const pay = async (year) => {
      await site.goto(`http://localhost:${PORT}/pay`);
      await site.locator('[name=f1]').fill('4000 0566 5566 5556');
      await site.locator('[name=s1]').selectOption('07');
      await site.locator('[name=s2]').selectOption(year);
      await site.locator('[name=f2]').fill('737');
      await site.locator('[name=c1]').selectOption('VN');
      await site.locator('[name=a1]').fill('Tan Dan');
      await site.locator('[name=a3]').fill('Khoai Chau');
      await site.locator('[name=a4]').selectOption('HY');
      await site.locator('[name=ph]').fill('0379003648');
      await site.keyboard.press('Escape');
      await site.locator('#go').click();
      await site.waitForURL(/\/welcome$/);
    };
    await pay('2032');
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    const cardText = (await saveCard.textContent()) ?? '';
    const cardName = saveCard.getByRole('textbox', { name: 'Tên thẻ' });
    check(
      'nhập thẻ vào trang thanh toán (kiểu trang Apple): hỏi lưu thẻ, chỉ hiện 4 số cuối',
      cardText.includes('Lưu thẻ') && cardText.includes('•••• 5556 · 07/32') && !cardText.includes('4000') && (await cardName.inputValue()) === 'Visa •••• 5556',
      `${cardText} / ${await cardName.inputValue()}`,
    );
    check('kèm địa chỉ thanh toán, có ô để bỏ chọn', cardText.includes('Lưu cả địa chỉ: Tan Dan, Khoai Chau, Hung Yen, Viet Nam') && (await saveCard.getByRole('checkbox').isChecked()), cardText);
    if (shots) await site.screenshot({ path: join(shots, 'card-save.png') });
    await cardName.fill('Visa cá nhân');
    await saveCard.getByRole('button', { name: 'Lưu', exact: true }).click();
    for (let i = 0; i < 100 && !(await forms()).some((e) => e.values.number === '4000056655665556'); i++) await site.waitForTimeout(100);
    const savedCard = (await forms()).filter((e) => e.values.number === '4000056655665556');
    for (let i = 0; i < 50 && !(await forms()).some((e) => e.values.street === 'Tan Dan'); i++) await site.waitForTimeout(100);
    const billing = (await forms()).find((e) => e.values.street === 'Tan Dan')?.values ?? {};
    check('lưu luôn địa chỉ thanh toán: đường, thành phố, tỉnh, quốc gia, điện thoại', billing.city === 'Khoai Chau' && billing.region === 'Hung Yen' && billing.country === 'Viet Nam' && billing.tel === '0379003648', JSON.stringify(billing));
    check('lưu thẻ: đủ số thẻ, hạn, CVV, đúng tên đã gõ', savedCard.length === 1 && savedCard[0].title === 'Visa cá nhân' && savedCard[0].values.exp === '07/32' && savedCard[0].values.csc === '737', JSON.stringify(savedCard));
    await pay('2032');
    await site.waitForTimeout(2000);
    check('nhập lại thẻ đã lưu: không hỏi', !(await saveCard.isVisible()));
    await pay('2033');
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('thẻ gia hạn (hạn mới): hỏi cập nhật', ((await saveCard.textContent()) ?? '').includes('Cập nhật hạn thẻ'));
    await saveCard.getByRole('button', { name: 'Cập nhật' }).click();
    for (let i = 0; i < 100 && !(await forms()).some((e) => e.values.exp === '07/33'); i++) await site.waitForTimeout(100);
    const renewed = (await forms()).filter((e) => e.values.number === '4000056655665556');
    check('cập nhật hạn, không tạo thẻ trùng', renewed.length === 1 && renewed[0].values.exp === '07/33' && renewed[0].title === 'Visa cá nhân', JSON.stringify(renewed));
    await site.goto(`http://localhost:${PORT}/pay`);
    await site.locator('[name=f1]').click();
    await ui.locator('.panel .row', { hasText: 'Visa cá nhân' }).click();
    await site.waitForFunction(() => document.querySelector('[name=f1]').value !== '');
    const payFilled = await site.evaluate(() => ['f1', 's1', 's2', 'f2'].map((n) => document.querySelector(`[name=${n}]`).value));
    check('trang thanh toán chỉ có chữ bên cạnh ô: điền đủ số thẻ, tháng, năm, CVV', JSON.stringify(payFilled) === JSON.stringify(['4000056655665556', '07', '2033', '737']), JSON.stringify(payFilled));
    await site.goto(`http://localhost:${PORT}/pay`);
    await site.locator('[name=a1]').click();
    await ui.locator('.panel .row', { hasText: 'Tan Dan' }).click();
    await site.waitForFunction(() => document.querySelector('[name=a3]').value !== '');
    const addrFilled = await site.evaluate(() => ['c1', 'a1', 'a3', 'a4', 'ph'].map((n) => document.querySelector(`[name=${n}]`).value));
    check('điền địa chỉ đã lưu, cả ô chọn quốc gia và tỉnh', JSON.stringify(addrFilled) === JSON.stringify(['VN', 'Tan Dan', 'Khoai Chau', 'HY', '0379003648']), JSON.stringify(addrFilled));

    await site.goto(`http://localhost:${PORT}/ship2`);
    await site.locator('[name=n]').fill('Tran Thi B');
    await site.locator('[name=s]').fill('12 Hang Bai');
    await site.locator('[name=c]').fill('Ha Noi');
    await site.locator('[name=t]').fill('0912345678');
    await site.keyboard.press('Escape');
    await site.getByRole('button', { name: 'Tiếp tục' }).click();
    await site.waitForURL(/\/welcome$/);
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('gửi form giao hàng có địa chỉ mới: hỏi lưu địa chỉ', ((await saveCard.textContent()) ?? '').includes('Lưu địa chỉ') && (await saveCard.getByRole('textbox', { name: 'Tên địa chỉ' }).inputValue()) === '12 Hang Bai, Ha Noi', await saveCard.textContent());
    await saveCard.getByRole('button', { name: 'Lưu', exact: true }).click();
    for (let i = 0; i < 50 && !(await forms()).some((e) => e.values.street === '12 Hang Bai'); i++) await site.waitForTimeout(100);
    check('lưu địa chỉ: có trong danh sách điền', (await forms()).some((e) => e.kind === 'address' && e.values.street === '12 Hang Bai' && e.values.name === 'Tran Thi B'));

    await site.goto(`http://localhost:${PORT}/stripe`);
    const cardFrame = site.frameLocator('iframe');
    await cardFrame.locator('[name=cardnumber]').fill('5555 5555 5555 4444');
    await cardFrame.locator('[name=cardnumber]').press('Tab');
    await cardFrame.locator('[name=exp-date]').fill('12 / 30');
    await cardFrame.locator('[name=exp-date]').press('Tab');
    await cardFrame.locator('[name=cvc]').fill('123');
    await cardFrame.locator('[name=cvc]').press('Tab');
    await site.waitForTimeout(300);
    await site.locator('#paybtn').click();
    await site.waitForURL(/\/welcome$/);
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('ô thẻ nằm trong khung của bên thanh toán (kiểu Stripe): vẫn hỏi lưu thẻ', ((await saveCard.textContent()) ?? '').includes('•••• 4444 · 12/30'), await saveCard.textContent());
    await saveCard.getByRole('button', { name: 'Lưu', exact: true }).click();
    for (let i = 0; i < 50 && !(await forms()).some((e) => e.values.number === '5555555555554444'); i++) await site.waitForTimeout(100);
    const framedCard = (await forms()).find((e) => e.values.number === '5555555555554444');
    check('thẻ từ khung: đủ số, hạn, CVV', framedCard?.values.exp === '12/30' && framedCard?.values.csc === '123' && framedCard?.title === 'Mastercard •••• 4444', JSON.stringify(framedCard));

    // A site-only email address on sign-up pages.
    await ext.evaluate(() => chrome.storage.local.set({ 'kaipass.alias': 'theo@gmail.com' }));
    await site.goto(`http://localhost:${PORT}/register`);
    await site.locator('[name=email]').click();
    await ui.locator('.panel [data-alias]').waitFor({ state: 'visible' });
    const alias = (await ui.locator('.panel .alias').textContent()) ?? '';
    check('trang đăng ký: đề nghị email riêng cho trang', /^theo\+[a-z0-9]+@gmail\.com$/.test(alias), alias);
    await ui.locator('.panel [data-alias]').click();
    check('chọn email riêng: điền vào ô email', (await site.locator('[name=email]').inputValue()) === alias);
    await site.goto(`http://localhost:${PORT}/login`);
    await site.locator('[name=email]').click();
    await ui.locator('.panel .row').first().waitFor({ state: 'visible' });
    check('trang đăng nhập: không đề nghị email riêng', (await ui.locator('.panel [data-alias]').count()) === 0);
    await ext.evaluate(() => chrome.storage.local.remove('kaipass.alias'));

    // Per-site settings.
    await ext.evaluate(() => chrome.storage.local.set({ 'kaipass.sites': { localhost: { generator: false, icon: false } } }));
    await site.goto(`http://localhost:${PORT}/register`);
    await site.locator('[name=password]').click();
    await site.waitForTimeout(800);
    check('tắt gợi ý mật khẩu mạnh cho riêng trang: không hiện', (await ui.locator('.panel .gen').count()) === 0 || !(await ui.locator('.panel .gen').isVisible()));
    await site.goto(`http://localhost:${PORT}/login`);
    await site.locator('[name=email]').click();
    await site.waitForTimeout(800);
    check('tắt biểu tượng cho riêng trang: ô đăng nhập không có biểu tượng', !(await ui.locator('.badge').isVisible().catch(() => false)));
    await site.goto(`http://127.0.0.1:${PORT}/login`);
    await site.locator('[name=email]').click();
    await ui.locator('.badge').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    check('trang khác vẫn theo cài đặt chung', await ui.locator('.badge').isVisible());
    await ext.evaluate(() => chrome.storage.local.remove('kaipass.sites'));
    await openPopup();

    // Only one login saved for the page: the card names it; another name typed there is another account.
    await site.goto(`http://localhost:${PORT}/pw-only`);
    await site.locator('[name=password]').fill('pw-grace');
    await site.getByRole('button', { name: 'Unlock' }).click();
    await site.waitForURL(/\/welcome$/);
    await saveCard.waitFor({ state: 'visible', timeout: 10000 });
    check('trang chỉ hỏi mật khẩu, trang có một tài khoản: thẻ ghi sẵn tên tài khoản đó', (await savedName()) === 'alice@example.com' && (await saveCard.textContent()).includes('Cập nhật mật khẩu'));
    await saveCard.getByRole('textbox', { name: 'Tên đăng nhập' }).fill('grace@example.com');
    await saveCard.getByRole('button', { name: 'Cập nhật', exact: true }).click();
    await waitIndex((all) => all.some((e) => e.password === 'pw-grace'));
    const afterGrace = await fillIndex();
    check(
      'đổi tên trong thẻ: lưu thành tài khoản mới, không ghi đè tài khoản cũ',
      afterGrace.find((e) => e.password === 'pw-grace')?.username === 'grace@example.com' && afterGrace.find((e) => e.username === 'alice@example.com')?.password === 's3cret-pw',
    );

    // Claude Code on this computer, reached through KaiPass Desktop's native messaging host.
    writeFileSync(claudeReply, JSON.stringify({ items: [{ type: 'login', title: 'Zalo', username: '0901234567', password: 'zalo-pass', url: '', otp: '', notes: '', fields: [] }] }));
    const full = await ctx.newPage();
    full.on('pageerror', (e) => problems.push(e.message));
    await full.setViewportSize({ width: 1200, height: 800 });
    // "Talk to apps on this computer" is an optional permission; the browser's prompt is played here.
    await full.addInitScript(() => {
      window.__perm = { granted: false, answer: false, asked: 0 };
      const contains = chrome.permissions.contains.bind(chrome.permissions);
      chrome.permissions.contains = async (p) => (p.permissions?.includes('nativeMessaging') ? window.__perm.granted : contains(p));
      chrome.permissions.request = async () => {
        window.__perm.asked++;
        window.__perm.granted = window.__perm.answer;
        return window.__perm.answer;
      };
    });
    await full.goto(`chrome-extension://${EXT_ID}/index.html`);
    await full.getByRole('button', { name: 'Cài đặt' }).click();
    const aiTab = full.getByRole('dialog', { name: 'Cài đặt' });
    await aiTab.getByRole('button', { name: 'Claude AI', exact: true }).click();
    await aiTab.getByLabel('Chạy Claude bằng').selectOption('claude-code');
    const notAllowed = await aiTab.getByText('chưa được phép', { exact: false }).waitFor({ timeout: 10000 }).then(() => true, () => false);
    check(
      'extension: chọn Claude Code là xin quyền, từ chối thì lựa chọn vẫn được lưu và báo rõ',
      notAllowed && (await full.evaluate(() => window.__perm.asked)) === 1 && (await full.evaluate(() => localStorage.getItem('kaipass.aiBackend'))) === 'claude-code',
    );
    await full.evaluate(() => (window.__perm.answer = true));
    await aiTab.getByRole('button', { name: 'Kiểm tra', exact: true }).click();
    const reached = await aiTab
      .getByText('Claude Code 9.9.9 · đã đăng nhập')
      .waitFor({ timeout: 15000 })
      .then(() => true, async () => (await aiTab.textContent()).slice(-300));
    check('extension: gọi được Claude Code trên máy qua KaiPass Desktop', reached === true, String(reached));
    await aiTab.getByRole('button', { name: 'Đóng' }).click();
    await full.getByRole('button', { name: 'Thêm', exact: true }).click();
    await full.getByRole('menuitem', { name: 'Dán tin nhắn (Claude)…' }).click();
    await full.getByLabel('Tin nhắn có thông tin tài khoản').fill('zalo: 0901234567 / zalo-pass');
    await full.getByRole('button', { name: 'Tách bằng Claude' }).click();
    await full.getByLabel('Tên', { exact: true }).waitFor();
    check('extension: Claude Code tách tin nhắn thành mục', (await full.getByLabel('Tên', { exact: true }).inputValue()) === 'Zalo' && (await full.getByLabel('Mật khẩu', { exact: true }).inputValue()) === 'zalo-pass');
    const call = JSON.parse(readFileSync(claudeLog, 'utf8').trim().split('\n').at(-1));
    check(
      'extension: nội dung đi qua stdin của Claude Code, chạy khoá chặt',
      call.content.some((b) => b.type === 'text' && b.text.includes('zalo-pass')) && call.args.includes('--safe-mode') && !call.args.join(' ').includes('zalo-pass'),
    );
    await full.close();

    // Locking forgets the remembered master password.
    await ext.getByRole('button', { name: 'Mở bộ lọc' }).click();
    await ext.getByRole('button', { name: 'Khoá' }).click();
    await ext.getByLabel('Master password').waitFor();
    await ext.goto(popupUrl);
    await ext.getByLabel('Master password').waitFor();
    check('bấm Khoá thì lần mở sau phải nhập master password', true);
    await site.goto(`http://localhost:${PORT}/login`);
    await site.waitForTimeout(800);
    check('đã khoá thì không hiện thẻ gợi ý', !(await ui.locator('.toast').isVisible().catch(() => false)));
    await site.locator('[name=email]').click();
    await ui.locator('.badge').click();
    await ui.locator('.panel .action').waitFor({ state: 'visible' });
    check('đã khoá: danh sách có nút "Mở khoá"', (await ui.locator('.panel .action').textContent()) === 'Mở khoá');
    const [win] = await Promise.all([ctx.waitForEvent('page'), ui.locator('.panel .action').click()]);
    await win.waitForLoadState();
    check('bấm "Mở khoá" mở cửa sổ KaiPass gắn với tab đang xem', /index\.html\?popup&tab=\d+&unlock/.test(win.url()), win.url());
    // Unlock there: the window closes itself and the page shows the accounts without a reload.
    await win.getByLabel('Master password').fill(PW);
    await Promise.all([win.waitForEvent('close', { timeout: 15000 }), win.getByRole('button', { name: 'Mở khoá', exact: true }).click()]);
    check('mở khoá xong, cửa sổ tự đóng', win.isClosed());
    await ui.locator('.panel .row').first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    check('trang đang báo "đang khoá" tự hiện tài khoản sau khi mở khoá, không cần tải lại', (await ui.locator('.panel').textContent()).includes('alice@example.com') && !(await ui.locator('.panel').textContent()).includes('đang khoá'), await ui.locator('.panel').textContent());
    await ui.locator('.toast').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    check('thẻ gợi ý cũng hiện ra sau khi mở khoá', await ui.locator('.toast').isVisible());

    // The auto-lock time passing while the computer is in use does not lock in the middle of work.
    const idle = await ext.evaluate(async () => {
      const r = (await chrome.storage.session.get('kaipass.unlock'))['kaipass.unlock'];
      await chrome.storage.session.set({ 'kaipass.unlock': { ...r, until: Date.now() - 1000 } });
      return chrome.idle.queryState(r.minutes * 60);
    });
    await site.goto(`http://localhost:${PORT}/login`);
    await site.locator('[name=email]').click();
    await ui.locator('.panel').waitFor({ state: 'visible', timeout: 10000 });
    const stillOpen = (await ui.locator('.panel').textContent()).includes('alice@example.com');
    const renewedUntil = await ext.evaluate(async () => (await chrome.storage.session.get('kaipass.unlock'))['kaipass.unlock']?.until ?? 0);
    if (idle === 'active') check('hết giờ tự khoá nhưng máy vẫn đang được dùng: không khoá giữa chừng', stillOpen && renewedUntil > Date.now());
    else check('hết giờ tự khoá và máy không được dùng: khoá', !stillOpen, idle);

    // Lock again for the checks that follow.
    await ext.goto(popupUrl);
    await ext.getByTestId('suggestions').or(ext.getByLabel('Master password')).first().waitFor();
    if (await ext.getByRole('button', { name: 'Khoá' }).count()) await ext.getByRole('button', { name: 'Khoá' }).first().click();
    await ext.getByLabel('Master password').waitFor();
    await win.close().catch(() => {});
    const stored = await ext.evaluate(async () => JSON.stringify(await chrome.storage.local.get()) + JSON.stringify({ ...localStorage }));
    check('master password không bị ghi xuống đĩa', !stored.includes(PW), stored.slice(0, 200));

    // ---- the fingerprint window gets out of the way once it has unlocked ----
    // (A virtual fingerprint reader stands in for Touch ID / Windows Hello.)
    const bioPage = await ctx.newPage();
    await bioPage.setViewportSize({ width: 1100, height: 800 });
    const bioCdp = await ctx.newCDPSession(bioPage);
    await bioCdp.send('WebAuthn.enable');
    await bioCdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
    });
    await bioPage.goto(`chrome-extension://${EXT_ID}/index.html`);
    await bioPage.getByLabel('Master password').fill(PW);
    await bioPage.getByRole('button', { name: 'Mở khoá', exact: true }).click();
    await bioPage.getByRole('button', { name: 'Cài đặt' }).click();
    await bioPage.getByRole('switch', { name: 'Vân tay / mật khẩu máy' }).click();
    await bioPage.getByLabel('Xác nhận master password').fill(PW);
    await bioPage.getByRole('button', { name: 'Bật', exact: true }).click();
    await bioPage.getByText('Đã bật mở khoá bằng vân tay').waitFor();
    await bioPage.getByRole('dialog', { name: 'Cài đặt' }).getByRole('button', { name: 'Đóng' }).click();
    await bioPage.getByRole('button', { name: 'Khoá' }).first().click();
    await bioPage.getByLabel('Master password').waitFor();
    // The same page (it has the fingerprint reader) now plays the window the toolbar popup opens.
    const closed = bioPage.waitForEvent('close', { timeout: 20000 }).then(() => true, () => false);
    await bioPage.goto(`chrome-extension://${EXT_ID}/index.html?popup&bio&tab=${tabId}`).catch(() => {});
    check('cửa sổ vân tay tự đóng ngay sau khi mở khoá', await closed);
    check('mở khoá bằng vân tay: KaiPass đã mở, trang web có gợi ý ngay', await ext.evaluate(async () => !!(await chrome.storage.session.get('kaipass.unlock'))['kaipass.unlock'] && ((await chrome.storage.session.get('kaipass.fill'))['kaipass.fill'] ?? []).length > 0));
    await ext.goto(popupUrl);
    await ext.getByRole('button', { name: 'Khoá' }).first().click();
    await ext.getByLabel('Master password').waitFor();

    // Google Drive from inside the extension. Google's sign-in window cannot be driven from a test,
    // so chrome.identity.launchWebAuthFlow is replaced by a stub that answers like Google would.
    const drive = fakeDrive();
    await ctx.route('https://www.googleapis.com/**', drive.handler);
    await ext.addInitScript(() => {
      window.__flows = [];
      chrome.identity.launchWebAuthFlow = async ({ url, interactive, abortOnLoadForNonInteractive, timeoutMsForNonInteractive }) => {
        const q = new URL(url).searchParams;
        window.__flows.push({ interactive, prompt: q.get('prompt'), redirect: q.get('redirect_uri'), scope: q.get('scope'), hint: q.get('login_hint'), abortOnLoadForNonInteractive, timeoutMsForNonInteractive });
        return `${q.get('redirect_uri')}#access_token=fake-token&token_type=Bearer&expires_in=3600&state=${q.get('state')}`;
      };
    });
    await ext.goto(popupUrl);
    await ext.getByRole('button', { name: 'Quên master password?' }).click();
    await ext.getByText('Xoá dữ liệu trên thiết bị này', { exact: true }).first().click();
    await ext.getByLabel('Gõ "XOÁ" để xác nhận').fill('xoa');
    await ext.getByRole('button', { name: 'Xoá dữ liệu trên thiết bị này' }).click();
    await ext.getByRole('button', { name: /Lưu trên Google Drive/ }).click();
    check('hiện địa chỉ redirect cần khai báo với Google', (await ext.locator('code.wrap').textContent()) === `https://${EXT_ID}.chromiumapp.org/`);
    
    await ext.getByRole('button', { name: 'Đăng nhập Google' }).click();
    await ext.getByLabel('Master password', { exact: true }).fill(PW);
    await ext.getByLabel('Nhập lại').fill(PW);
    await ext.getByRole('button', { name: 'Tạo vault' }).click();
    await ext.getByTestId('suggestions').waitFor();
    const flow = (await ext.evaluate(() => window.__flows))[0];
    check('extension xin đúng quyền drive.file qua địa chỉ redirect của nó', flow.interactive === true && flow.scope.endsWith('/auth/drive.file') && flow.redirect === `https://${EXT_ID}.chromiumapp.org/`, JSON.stringify(flow));
    check('lần đầu kết nối Drive: Google cho chọn tài khoản', flow.prompt === 'select_account' && !flow.hint, JSON.stringify(flow));
    check('extension tạo vault trên Drive', drive.state.rev === 1 && drive.state.file.length > 500);

    // When Google's token has expired the extension renews it without asking.
    await ext.evaluate(() => chrome.storage.session.remove('kaipass.gtoken'));
    await openPopup();
    await ext.getByRole('button', { name: 'Mở bộ lọc' }).click();
    await ext.locator('[data-testid=sync-status][data-status=synced]').waitFor({ timeout: 15000 });
    const renew = (await ext.evaluate(() => window.__flows)).at(-1);
    check('hết phiên Google thì extension tự gia hạn, không cần bấm', renew.interactive === false && renew.prompt === 'none', JSON.stringify(renew));
    check(
      'tự gia hạn nói rõ tài khoản Google nào (trình duyệt đăng nhập nhiều tài khoản vẫn gia hạn được)',
      renew.hint === 'theo@example.com' && renew.abortOnLoadForNonInteractive === false && renew.timeoutMsForNonInteractive > 0,
      JSON.stringify(renew),
    );

    // Another device adds a login; visiting a login page brings it into the suggestions without
    // opening KaiPass.
    await addOnOtherDevice(drive, 'Từ máy khác', `http://localhost:${PORT}/login`, 'frank', 'pw-frank');
    const revBefore = drive.state.rev;
    await site.goto(`http://localhost:${PORT}/login`);
    let synced = false;
    for (let i = 0; i < 100 && !synced; i++) {
      const list = await ext.evaluate(async () => (await chrome.storage.session.get('kaipass.fill'))['kaipass.fill'] ?? []);
      synced = list.some((e) => e.username === 'frank');
      if (!synced) await site.waitForTimeout(100);
    }
    check('đồng bộ nền: gợi ý có tài khoản thêm từ máy khác', synced);
    await site.reload();
    await ui.locator('.toast').waitFor({ state: 'visible', timeout: 10000 });
    check('trang đăng nhập gợi ý tài khoản vừa đồng bộ', (await ui.locator('.toast').textContent()).includes('Từ máy khác'));
    await ext.locator('li .item-title', { hasText: 'Từ máy khác' }).waitFor({ state: 'attached', timeout: 10000 });
    check('cửa sổ KaiPass đang mở cũng thấy tài khoản đó', true);
    check('đồng bộ nền không ghi đè file trên Drive khi không có gì mới', drive.state.rev === revBefore);

    // Saving from the page in Drive mode uploads to Drive.
    await site.goto(`http://localhost:${PORT}/signin`);
    await site.locator('[name=email]').fill('gina');
    await site.locator('[name=password]').fill('pw-gina');
    await site.getByRole('button', { name: 'Sign in' }).click();
    await site.waitForURL(/\/welcome$/);
    await ui.locator('.save').waitFor({ state: 'visible', timeout: 10000 });
    await ui.locator('.save').getByRole('button', { name: 'Lưu', exact: true }).click();
    let uploaded = false;
    for (let i = 0; i < 100 && !uploaded; i++) {
      uploaded = drive.state.rev > revBefore;
      if (!uploaded) await site.waitForTimeout(100);
    }
    const onDrive = uploaded
      ? [...(await kdbxweb.Kdbx.load(new Uint8Array(drive.state.file).buffer, new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(PW)))).getDefaultGroup().allEntries()].map((e) => e.fields.get('UserName'))
      : [];
    check('lưu từ trang khi dùng Drive: tải lên Drive, giữ cả mục của máy khác', onDrive.includes('gina') && onDrive.includes('frank'), onDrive.join());

    check('không có lỗi trong console', problems.length === 0, problems.join(' | '));
  } catch (e) {
    console.error(e);
    failures++;
  } finally {
    await ctx.close();
    server.close();
  }
  console.log(failures ? `\n${failures} kiểm tra thất bại` : '\nTất cả kiểm tra đều đạt');
  process.exit(failures ? 1 : 0);
})();
