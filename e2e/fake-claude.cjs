#!/usr/bin/env node
// Stands in for the `claude` command in tests: answers --version and `auth status`, and for a
// headless run records what it was given (to FAKE_CLAUDE_LOG) and returns FAKE_CLAUDE_REPLY.
const fs = require('node:fs');

const args = process.argv.slice(2);
const loggedIn = !!process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.FAKE_CLAUDE_LOGGED_IN === '1';

if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn, authMethod: process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'oauth_token' : loggedIn ? 'claude.ai' : 'none' }));
  process.exit(0);
}

let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const flag = (name) => args[args.indexOf(name) + 1];
  const message = JSON.parse(input.trim().split('\n')[0]);
  if (process.env.FAKE_CLAUDE_LOG) {
    fs.appendFileSync(
      process.env.FAKE_CLAUDE_LOG,
      `${JSON.stringify({
        args,
        cwd: process.cwd(),
        token: process.env.CLAUDE_CODE_OAUTH_TOKEN || '',
        system: fs.readFileSync(flag('--system-prompt-file'), 'utf8'),
        schema: JSON.parse(flag('--json-schema')),
        content: message.message.content,
      })}\n`,
    );
  }
  console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
  if (!loggedIn) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }));
    process.exit(1);
  }
  // Like the real one, `auth status` trusts any token; only a request finds out it is dead.
  if ((process.env.CLAUDE_CODE_OAUTH_TOKEN || '').includes('revoked')) {
    const said = 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}';
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: said }));
    process.exit(1);
  }
  if (JSON.parse(flag('--json-schema')).properties?.ok) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '{"ok":true}', structured_output: { ok: true } }));
    process.exit(0);
  }
  if (process.env.FAKE_CLAUDE_FAIL) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: process.env.FAKE_CLAUDE_FAIL }));
    process.exit(1);
  }
  if (process.env.FAKE_CLAUDE_STOP) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: process.env.FAKE_CLAUDE_STOP, result: '' }));
    process.exit(0);
  }
  const reply = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_REPLY, 'utf8'));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(reply), structured_output: reply }));
});
