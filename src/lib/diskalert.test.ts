import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diskAlertStep, diskAlertText, usedPercent } from './diskalert.js';

test('used percent matches df: used over used plus what users may still write', () => {
  assert.equal(usedPercent({ blocks: 100, bfree: 60, bavail: 55 }), 42);
  assert.equal(usedPercent({ blocks: 100, bfree: 0, bavail: 0 }), 100);
  assert.equal(usedPercent({ blocks: 0, bfree: 0, bavail: 0 }), 0);
});

test('crossing 80% announces once; staying there announces nothing', () => {
  assert.deepEqual(diskAlertStep(79, 0), { level: 0, announce: null });
  assert.deepEqual(diskAlertStep(81, 0), { level: 80, announce: 80 });
  assert.deepEqual(diskAlertStep(85, 80), { level: 80, announce: null });
});

test('90% announces again, and a jump straight past both announces 90 only', () => {
  assert.deepEqual(diskAlertStep(91, 80), { level: 90, announce: 90 });
  assert.deepEqual(diskAlertStep(95, 0), { level: 90, announce: 90 });
  assert.deepEqual(diskAlertStep(92, 90), { level: 90, announce: null });
});

test('dropping below 75% re-arms; hovering between 75 and 80 does not', () => {
  assert.deepEqual(diskAlertStep(78, 80), { level: 80, announce: null });
  assert.deepEqual(diskAlertStep(74, 90), { level: 0, announce: null });
  assert.deepEqual(diskAlertStep(81, 0), { level: 80, announce: 80 });
});

test('the alert names the usage and free space, and mentions the owner when set', () => {
  const t = diskAlertText({ pct: 82, freeBytes: 17 * 2 ** 30, totalBytes: 98 * 2 ** 30, owner: 'UOWN' });
  assert.match(t, /^<@UOWN> :warning: \*Oneshot server disk 82% used\* — 17 GB free of 98 GB/);
  assert.doesNotMatch(diskAlertText({ pct: 82, freeBytes: 1, totalBytes: 2, owner: '' }), /<@/);
});
