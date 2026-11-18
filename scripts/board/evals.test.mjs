/** Grader records → rows. Pure filesystem on a temp run dir. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalRows, evalsFor } from './evals.mjs';

const journal = { runId: 'r-ev', iid: 42 };
const temps = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
function runDir(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'board-evals-'));
  temps.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}

const DESIGN = {
  iid: 42,
  rounds: [
    { at: '2026-11-12T10:00:00.000Z', attempt: 0, pass: false, files: [
      { file: 'design/login.html', owner: 'login', kind: 'html', status: 'missing-on-disk' },
      { file: 'design/login.png', owner: 'login', kind: 'screenshot', status: 'attached' },
    ] },
    { at: '2026-11-12T10:20:00.000Z', attempt: 1, pass: true, files: [
      { file: 'design/login.html', owner: 'login', kind: 'html', status: 'attached' },
      { file: 'design/login.png', owner: 'login', kind: 'screenshot', status: 'attached' },
    ] },
  ],
};
const VERIFY = {
  iid: 42,
  rounds: [
    { at: '2026-11-12T12:00:00.000Z', attempt: 0, droppedOrphans: ['TC-15'], pass: false, unresolved: false,
      issues: [{ id: 'TC-03', kind: 'no-evidence', detail: 'reported pass with no evidence line' }] },
    { at: '2026-11-12T12:09:00.000Z', attempt: 1, droppedOrphans: [], issues: [], pass: true, unresolved: false },
  ],
};

test('a run with both records ships one row per round, keyed by grader and round', () => {
  const dir = runDir({ 'design-eval.json': DESIGN, 'verify-eval.json': VERIFY });
  const rows = evalsFor(dir, journal, 'op');
  assert.deepEqual(rows.map((r) => r.id), ['r-ev:design:0', 'r-ev:design:1', 'r-ev:verify:0', 'r-ev:verify:1']);
  for (const r of rows) {
    assert.equal(r.run_id, 'r-ev');
    assert.equal(r.ticket_iid, 42);
    assert.equal(r.operator_id, 'op');
  }
  const d0 = rows[0];
  assert.equal(d0.grader, 'design');
  assert.equal(d0.round, 0);
  assert.equal(d0.attempt, 0);
  assert.equal(d0.pass, false);
  assert.equal(d0.unresolved, false);
  assert.equal(d0.at, '2026-11-12T10:00:00.000Z');
  assert.deepEqual(d0.detail, { files: DESIGN.rounds[0].files });
  const v0 = rows[2];
  assert.equal(v0.grader, 'verify');
  assert.deepEqual(v0.detail, { issues: VERIFY.rounds[0].issues, droppedOrphans: ['TC-15'] });
  assert.equal(rows[3].pass, true);
  assert.deepEqual(rows[3].detail, { issues: [], droppedOrphans: [] });
});

test('a verify round that gave up is marked unresolved', () => {
  const rows = evalRows('verify', { iid: 42, rounds: [{ at: '2026-11-12T12:00:00Z', attempt: 1, pass: false, unresolved: true, issues: [{ id: 'TC-09', kind: 'id-drift', detail: 'x' }] }] }, journal, 'op');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unresolved, true);
  assert.equal(rows[0].pass, false);
});

test('a record in artifacts/ is read when the run dir has none', () => {
  const dir = runDir({ 'artifacts/verify-eval.json': VERIFY });
  assert.equal(evalsFor(dir, journal, 'op').length, 2);
});

test('nothing ships without a record, a journal, or a well-formed file', () => {
  assert.deepEqual(evalsFor(runDir(), journal, 'op'), []);
  assert.deepEqual(evalsFor(runDir({ 'design-eval.json': DESIGN }), null, 'op'), []);
  assert.deepEqual(evalsFor(runDir({ 'design-eval.json': '{not json' }), journal, 'op'), []);
  assert.deepEqual(evalsFor(runDir({ 'design-eval.json': { iid: 42 } }), journal, 'op'), []);
  assert.deepEqual(evalsFor(runDir({ 'design-eval.json': { iid: 42, rounds: 'no' } }), journal, 'op'), []);
});

test('a malformed round is tolerated: bad fields default, strange items are dropped, the row still ships', () => {
  const rows = evalRows('design', { rounds: [{ at: 'yesterday', attempt: '2', pass: 'yes', files: [null, 'x', { file: 7 }] }, 'junk', null] }, journal, 'op');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].at, null);
  assert.equal(rows[0].attempt, 2);
  assert.equal(rows[0].pass, false, 'only a literal true passes');
  assert.deepEqual(rows[0].detail, { files: [{ file: '7', owner: '', kind: '', status: '' }] });
});
