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
  const reply = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_REPLY, 'utf8'));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(reply), structured_output: reply }));
});
