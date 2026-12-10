#!/usr/bin/env node
'use strict';
/**
 * PreToolUse on `StructuredOutput`: a phase that changed migrations does not
 * end while an app it touched has a stale or missing max_migration.txt.
 *
 * WHY AT THE END AND NOT ON EVERY WRITE. This used to be rule 3 of
 * migration-standards.cjs, on PostToolUse. A per-write check fires in the
 * middle of normal work: a session writes 0042_x.py first and the pointer on
 * the next write, so the first write always drew a "fix this" for a file
 * about to be fixed. And a PostToolUse block is only feedback; a session that
 * never updated the pointer could still end, and `manage.py check` then fails
 * with dlm.E004 for whoever pulls next. Here a refusal sends the session back
 * to write one line before its answer is accepted (see design-flow-guard.cjs
 * for why StructuredOutput is the place a phase can still be stopped).
 *
 * WHICH APPS. Only those whose numbered migrations this branch changed, by the
 * branch against its merge-base with the base branch (implement commits as it
 * goes, so `git status` alone would miss them) plus untracked files. An app
 * the ticket never touched is not this phase's to fix.
 *
 * WHICH PHASES. Only those that may write the worktree; a phase that cannot
 * write the pointer must not be refused for it.
 *
 * Fail-open, like every guard here.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const C = require(path.join(__dirname, '_common.cjs'));

C.bailIfNotOneshot();

const NUMBERED = /^\d{4}_.*\.py$/;
const MIGRATION = /^apps\/[^/]+\/migrations\/\d{4}_[^/]*\.py$/;

function git(worktree, args) {
  return execFileSync('git', ['-C', worktree, ...args], {
    encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function writesWorktree(worktree) {
  return (process.env.ONESHOT_WRITE_SCOPES || '').split(':').filter(Boolean)
    .some((scope) => C.isInside(worktree, scope));
}

/** The merge-base with the base branch, or null when neither ref resolves. */
function mergeBase(worktree) {
  const cfg = C.loadConfig('project.json') || {};
  const base = (cfg.branches && cfg.branches.base) || 'dev';
  for (const ref of [`origin/${base}`, base]) {
    try { return git(worktree, ['merge-base', 'HEAD', ref]).trim(); } catch { /* next */ }
  }
  return null;
}

/** Migration directories this branch added, changed or deleted a numbered migration in. */
function touchedDirs(worktree) {
  const files = git(worktree, ['ls-files', '--others', '--exclude-standard']).split('\n');
  const mb = mergeBase(worktree);
  if (mb) files.push(...git(worktree, ['diff', '--name-only', mb, '--']).split('\n'));
  else files.push(...git(worktree, ['diff', '--name-only', 'HEAD', '--']).split('\n'));
  return [...new Set(files.filter((f) => MIGRATION.test(f)).map((f) => path.dirname(f)))];
}

/**
 * max_migration.txt must name the highest-numbered migration in the directory,
 * which is what makes a task that adds two migrations point at the later one.
 */
function staleness(dir) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return null; }
  const numbered = entries.filter((name) => NUMBERED.test(name)).sort();
  if (!numbered.length) return null;
  const highest = numbered[numbered.length - 1].replace(/\.py$/, '');

  const pointer = path.join(dir, 'max_migration.txt');
  if (!fs.existsSync(pointer)) return `${pointer} is missing. Create it containing exactly one line: ${highest}`;
  let current;
  try { current = fs.readFileSync(pointer, 'utf8').trim(); } catch { return null; }
  if (current === highest) return null;
  return `${pointer} says \`${current}\`, but the newest migration in that app is \`${highest}\`. ` +
    `Make it one line: ${highest}`;
}

try {
  const worktree = process.env.ONESHOT_WORKTREE || '';
  if (!worktree || !writesWorktree(worktree)) C.allow();

  const problems = touchedDirs(worktree)
    .map((rel) => staleness(path.join(worktree, rel)))
    .filter(Boolean);
  if (!problems.length) C.allow();

  C.event('max_migration_stale', { count: problems.length });
  C.deny(
    'Not finished: max_migration.txt is out of date in an app whose migrations you changed.\n' +
    `${problems.map((p) => `  - ${p}`).join('\n')}\n` +
    'django-linear-migrations needs it to name the highest-numbered migration (a task that adds ' +
    'several points at the last one), or `manage.py check` fails with dlm.E004 for whoever pulls ' +
    'next. Fix it, commit it with your other changes, then call StructuredOutput again.',
  );
} catch (err) {
  C.logFailure('max-migration-guard', err);
}

C.allow();
