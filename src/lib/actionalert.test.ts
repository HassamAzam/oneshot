import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gateForStop, notifyNeedsAction, resolveTester, testerNameFromLabel,
  type ActionDeps, type ActionLedger,
} from './actionalert.js';

test('only stops a person must answer are gates; retries and quota waits are not', () => {
  assert.equal(gateForStop('parked', 'awaiting plan approval — a dev reviewer comments `approved`')?.role, 'dev');
  assert.equal(gateForStop('parked', 'awaiting test-case approval — a QA reviewer comments `approved`')?.role, 'qa');
  assert.equal(gateForStop('parked', 'awaiting Not a Bug confirmation — a QA reviewer comments')?.key, 'not-a-bug');
  assert.equal(gateForStop('parked', 'awaiting a QA decision on the verify case(s) still failing')?.key, 'verify');
  assert.equal(gateForStop('parked', 'review: 2 threads need a person')?.key, 'review');
  assert.equal(gateForStop('parked', 'review: could not read the discussions — retrying on the next check'), null);
  assert.equal(gateForStop('parked', 'quota: the 5h window is spent'), null);
  assert.equal(gateForStop('blocked', 'worktree: git fetch failed')?.key, 'blocked');
  assert.equal(gateForStop('handoff', 'handed off')?.key, 'merge');
});

test('only person testing labels name a tester, across the project\'s real labels', () => {
  const real = ['AnoshaTesting', 'Arsal Testing', 'Automation Testing Done', 'Bilal Testing', 'E2E-Testing',
    'ExploratoryTesting', 'Fiza Testing', 'Gohar Testing', 'MahdeedTesting', 'MehtabTesting', 'Ready For Automation',
    'Ready for Automation Testing', 'Rikza Testing', 'Rimsha Testing', 'Testing', 'Usman Testing', 'ibrahim testing',
    'loadtesting', 'maaz-testing', 'next sprint testing', 'omer-testing', 'safa testing', 'testing-not-required',
    'zohaa-testing'];
  assert.deepEqual(real.map(testerNameFromLabel).filter(Boolean), [
    'anosha', 'arsal', 'bilal', 'fiza', 'gohar', 'mahdeed', 'mehtab', 'rikza', 'rimsha', 'usman', 'ibrahim', 'maaz',
    'omer', 'safa', 'zohaa',
  ]);
});

test('a tester resolves by override, then by the one member the name can only be', () => {
  assert.equal(resolveTester('arsal', ['arsal.t', 'x.y'], {}), 'arsal.t');
  assert.equal(resolveTester('usman', ['usman.a', 'usman.b'], {}), null);
  assert.equal(resolveTester('usman', ['usman.a', 'usman.b'], { usman: 'usman.b' }), 'usman.b');
  assert.equal(resolveTester('nobody', ['usman.a'], {}), null);
});

function harness(over: Partial<ActionDeps> = {}) {
  let ledger: ActionLedger = {};
  const posts: Array<{ text: string; thread?: string }> = [];
  let seq = 0;
  const deps: Partial<ActionDeps> = {
    channel: 'C1', owner: '',
    post: async (_c, text, thread) => { posts.push({ text, thread }); seq += 1; return `ts-${seq}`; },
    issue: async () => ({ assignees: ['dev.one'], labels: ['Loop', 'Arsal Testing'] }),
    slackId: async (u) => ({ 'dev.one': 'UDEV', 'arsal.t': 'UQA' } as Record<string, string>)[u] ?? null,
    members: async () => ['arsal.t', 'dev.one'],
    overrides: () => ({}),
    load: () => ledger,
    save: (l) => { ledger = l; },
    ...over,
  };
  return { deps, posts, ledger: () => ledger };
}

const RUN = { iid: 9200, title: 'A ticket', url: 'https://gitlab.example/9200', runId: 'r-a-1' };
const PLAN = 'awaiting plan approval — a dev reviewer comments `approved` on the ticket';
const CASES = 'awaiting test-case approval — a QA reviewer comments `approved` on the ticket';

test('the first gate posts one channel message mentioning the assignee', async () => {
  const h = harness();
  await notifyNeedsAction(RUN, 'parked', PLAN, h.deps);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0]!.thread, undefined);
  assert.match(h.posts[0]!.text, /Needs action.*#9200 A ticket/);
  assert.match(h.posts[0]!.text, /<@UDEV> · \*Plan approval\*/);
});

test('a later gate on the same ticket is a thread reply mentioning the tester', async () => {
  const h = harness();
  await notifyNeedsAction(RUN, 'parked', PLAN, h.deps);
  await notifyNeedsAction(RUN, 'parked', CASES, h.deps);
  assert.equal(h.posts.length, 2);
  assert.equal(h.posts[1]!.thread, 'ts-1');
  assert.match(h.posts[1]!.text, /^<@UQA> · \*Test-case approval\*/);
});

test('the same gate of the same run is told once, however often it parks', async () => {
  const h = harness();
  await notifyNeedsAction(RUN, 'parked', PLAN, h.deps);
  await notifyNeedsAction(RUN, 'parked', PLAN, h.deps);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.ledger()['9200']!.told, ['r-a-1:plan']);
});

test('a stop that needs nobody, or an unset channel, posts nothing', async () => {
  const h = harness();
  await notifyNeedsAction(RUN, 'parked', 'quota: window spent', h.deps);
  const off = harness({ channel: '' });
  await notifyNeedsAction(RUN, 'parked', PLAN, off.deps);
  assert.equal(h.posts.length + off.posts.length, 0);
});

test('an ambiguous tester is written out, not guessed, and the owner is mentioned when nobody resolves', async () => {
  const h = harness({
    owner: 'UOWN',
    issue: async () => ({ assignees: [], labels: ['Usman Testing'] }),
    members: async () => ['usman.a', 'usman.b'],
  });
  await notifyNeedsAction(RUN, 'parked', CASES, h.deps);
  assert.match(h.posts[0]!.text, /<@UOWN> `Usman Testing` · \*Test-case approval\*/);
});

test('a failing post is swallowed and leaves the gate untold, so a later stop can try again', async () => {
  const h = harness({ post: async () => { throw new Error('slack down'); } });
  await notifyNeedsAction(RUN, 'parked', PLAN, h.deps);
  assert.deepEqual(h.ledger(), {});
});
