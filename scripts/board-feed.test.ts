import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { MARK, parse } from './board-feed.js';

test('parse reads each command and its arguments', () => {
  assert.deepEqual(parse(['fleet']), { cmd: 'fleet', hours: null });
  assert.deepEqual(parse(['fleet', '72']), { cmd: 'fleet', hours: 72 });
  assert.deepEqual(parse(['run', '9174', 'r-abc_1']), { cmd: 'run', iid: 9174, runId: 'r-abc_1' });
  assert.deepEqual(parse(['run', '9174']), { cmd: 'run', iid: 9174, runId: null });
  assert.deepEqual(parse(['tail', '5']), { cmd: 'tail', iid: 5 });
  assert.deepEqual(parse(['stats', '7']), { cmd: 'stats', days: 7 });
  assert.deepEqual(parse(['report', '5', '5-r-1']), { cmd: 'report', iid: 5, archived: '5-r-1' });
  assert.deepEqual(parse(['report', '5']), { cmd: 'report', iid: 5, archived: null });
});

test('parse refuses what could reach the filesystem or is not a ticket', () => {
  assert.throws(() => parse(['report', '5', '../etc']), /bad archive name/);
  assert.throws(() => parse(['report', '5', '/abs']), /bad archive name/);
  assert.throws(() => parse(['tail', '0']), /not a ticket number/);
  assert.throws(() => parse(['tail', 'abc']), /not a ticket number/);
  assert.throws(() => parse(['drop-db']), /unknown command/);
  assert.deepEqual(parse(['run', '5', 'r/../x']), { cmd: 'run', iid: 5, runId: null }, 'a run id with a slash is ignored, not used');
});

test('the CLI answers on one marked line, and says what went wrong', () => {
  const run = (...args: string[]): { ok: boolean; error?: string } => {
    let out = '';
    try {
      out = execFileSync(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('scripts', 'board-feed.ts'), ...args], { encoding: 'utf8' });
    } catch (e) {
      out = String((e as { stdout?: string }).stdout ?? '');
    }
    const line = out.split('\n').find((l) => l.startsWith(`${MARK} `));
    assert.ok(line, `no ${MARK} line in: ${out}`);
    return JSON.parse(line.slice(MARK.length + 1));
  };
  const bad = run('nope');
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? '', /unknown command/);
  assert.equal(run('report', '999999998').ok, true, 'a run with nothing on disk is a 404 answer, not a failure');
});
