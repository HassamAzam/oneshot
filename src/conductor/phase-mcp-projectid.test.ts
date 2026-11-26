/**
 * A session's GitLab tools address the project the way the instance can route.
 *
 * The path form (`group%2Fproject`) is what a model passes on its own, and on
 * gitlab.arbisoft.com it matches no route at all. Our own calls fall back to
 * the number; a session's tools cannot, so the id is handed to the server as
 * GITLAB_PROJECT_ID, which it prefers over the argument.
 *
 * Ordered on purpose: the module remembers the id for the life of the process,
 * so the unresolved case has to run first.
 */
import '../lib/test-project-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvedProjectId } from '../lib/gitlab.js';
import { sessionMcpServers } from './phase.js';

process.env.GITLAB_TOKEN = 'test-token';
process.env.ONESHOT_GITLAB_TOKEN = '';

let answer: () => Response = () => { throw new Error('offline'); };
globalThis.fetch = (async () => answer()) as typeof fetch;

function sessionEnv(): Record<string, string> {
  const spec = sessionMcpServers({}) as { gitlab?: { env: Record<string, string> } };
  assert.ok(spec.gitlab, 'the GitLab server is configured for this session');
  return spec.gitlab.env;
}

test('before GitLab has been asked, the server is left to address the project itself', async () => {
  answer = () => { throw new Error('connect ETIMEDOUT'); };
  assert.equal(await resolvedProjectId(), null);
  assert.equal(sessionEnv().GITLAB_PROJECT_ID, undefined);
});

test('once the id is known, every tool call a session makes is addressed by it', async () => {
  answer = () => new Response(JSON.stringify({ id: 304 }), { status: 200 });
  assert.equal(await resolvedProjectId(), 304);
  assert.equal(sessionEnv().GITLAB_PROJECT_ID, '304');
});
