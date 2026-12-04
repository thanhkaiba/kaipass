/**
 * Native messaging host for the KaiPass browser extension: the browser starts it for one request,
 * it answers, and exits. It only runs Claude Code (see claude.cjs); it never sees the vault.
 * Messages are a 4-byte little-endian length followed by JSON, both ways.
 */
const claude = require('./claude.cjs');

const MAX_IN = 64 * 1024 * 1024;

function send(message) {
  const body = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]), () => process.exit(0));
}

async function handle(req) {
  if (req?.method === 'status') return claude.status({ token: req.token, verify: !!req.verify });
  if (req?.method === 'run') return claude.run(req);
  throw new Error('Yêu cầu không hợp lệ');
}

let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (buf.length < 4) return;
  const len = buf.readUInt32LE(0);
  if (len > MAX_IN) return send({ ok: false, error: 'Yêu cầu quá lớn' });
  if (buf.length < 4 + len) return;
  process.stdin.pause();
  let req;
  try {
    req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
  } catch {
    return send({ ok: false, error: 'Yêu cầu không đọc được' });
  }
  handle(req).then(
    (result) => send({ ok: true, result }),
    (e) => send({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  );
});
process.stdin.on('end', () => {
  if (buf.length < 4) process.exit(0);
});
