import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { fmtBytes, machineStats, parseMemAvailable, runsThatFit } from './machine.js';

const GIB = 2 ** 30;

test('runsThatFit keeps the reserve free and never goes negative', () => {
  assert.equal(runsThatFit(56 * GIB, 1.1 * GIB), 41);
  assert.equal(runsThatFit(56 * GIB, 1.1 * GIB, 0), 50);
  assert.equal(runsThatFit(5 * GIB, 1.1 * GIB), 0);
});

test('runsThatFit is unknown when the disk or the database size is', () => {
  assert.equal(runsThatFit(null, 1.1 * GIB), null);
  assert.equal(runsThatFit(56 * GIB, null), null);
  assert.equal(runsThatFit(56 * GIB, 0), null);
});

test('fmtBytes gives one decimal below ten and whole numbers above', () => {
  assert.equal(fmtBytes(56 * GIB), '56 GB');
  assert.equal(fmtBytes(1.1 * GIB), '1.1 GB');
  assert.equal(fmtBytes(98 * GIB), '98 GB');
  assert.equal(fmtBytes(512 * 2 ** 20), '512 MB');
  assert.equal(fmtBytes(900), '900 B');
});

test('parseMemAvailable reads MemAvailable in kB and nothing else', () => {
  const meminfo = 'MemTotal:       15982592 kB\nMemFree:         5242880 kB\nMemAvailable:   12582912 kB\n';
  assert.equal(parseMemAvailable(meminfo), 12582912 * 1024);
  assert.equal(parseMemAvailable('MemTotal: 1 kB\n'), null);
});

test('machineStats reads a real disk and memory', () => {
  const s = machineStats(Date.now(), tmpdir());
  assert.ok(s.diskTotal !== null && s.diskTotal > 0);
  assert.ok(s.diskFree !== null && s.diskFree > 0 && s.diskFree <= s.diskTotal);
  assert.ok(s.memTotal > 0 && s.memAvailable > 0 && s.memAvailable <= s.memTotal);
});
