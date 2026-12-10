import '../lib/test-project-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { denialsSince, hookEventsOffset, secretDenials, secretNoticeBody } from './secretnotice.js';

const WHO = { runId: 'r-1', phase: 'verify' };
const ev = (kind: string, detail: unknown, o: Partial<{ run_id: string; phase: string }> = {}) =>
  JSON.stringify({ ts: 1, kind, run_id: o.run_id ?? 'r-1', phase: o.phase ?? 'verify', ticket: '7', detail });

test("groups one phase's denials by file and route, and ignores everyone else's", () => {
  const text = [
    ev('denied_env_bash', { command: 'cat .env *** ***' }),
    ev('denied_env_bash', { command: 'cat /x/.env 2>&1' }),
    ev('denied_env_read', { tool: 'Read', target: '/x/.env' }),
    ev('denied_cypress_creds', { tool: 'Bash', command: '*** >> cypress.env.json' }),
    ev('denied_env_bash', { command: 'cat .env' }, { phase: 'implement' }),
    ev('denied_env_bash', { command: 'cat .env' }, { run_id: 'r-2' }),
    ev('PreToolUse', { tool: 'Bash' }),
    'not json',
  ].join('\n');
  assert.deepEqual(secretDenials(text, WHO), [
    { file: "Oneshot's `.env` (this desk's credentials)", via: '`cat`', count: 2 },
    { file: "Oneshot's `.env` (this desk's credentials)", via: 'the Read tool', count: 1 },
    { file: 'the Cypress test credentials', via: 'a shell command', count: 1 },
  ]);
});

test('the note never carries command text, even the masked shape', () => {
  const body = secretNoticeBody('verify', 'r-1', secretDenials(
    ev('denied_env_bash', { command: 'echo GITLAB_TOKEN=*** >> /x/.env' }), WHO,
  ));
  assert.match(body, /\| `echo` \| 1 \|/);
  assert.doesNotMatch(body, /GITLAB_TOKEN|\*\*\*|\/x\/\.env/);
});

test('the offset makes a phase see only events written after it started', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secretnotice-'));
  const file = join(dir, 'hook-events.jsonl');
  try {
    writeFileSync(file, `${ev('denied_env_bash', { command: 'cat .env' })}\n`);
    const from = hookEventsOffset(file);
    assert.equal(from > 0, true);
    appendFileSync(file, `${ev('denied_env_read', { tool: 'Read' })}\n`);
    assert.deepEqual(denialsSince(file, from, WHO).map((d) => d.via), ['the Read tool']);
    assert.equal(hookEventsOffset(join(dir, 'missing')), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
