/**
 * Tell the ticket when a phase tried to read a secret and secret-guard blocked it.
 *
 * WHY A TICKET COMMENT. secret-guard records each denial in
 * state/hook-events.jsonl, but that file lives on one desk: nobody else sees it,
 * and its owner can quietly trim it. A note on the ticket reaches everyone
 * watching the ticket, and removing one leaves a visible trace.
 *
 * WHY HERE AND NOT IN THE HOOK. A guard must be fast and must never touch the
 * network (hooks/_common.cjs). The conductor already posts to the ticket, so it
 * reads the phase's denials once the session has ended and posts one note.
 *
 * WHAT IT SAYS. Which file, by which tool or program, how many times. Never the
 * command, not even the masked one in the log: a ticket is read far more widely
 * than a desk's log, so any secret the mask missed would do more harm there.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { STATE } from '../lib/config.js';
import { addIssueNote } from '../lib/gitlab.js';
import { log } from '../lib/log.js';

export const HOOK_EVENTS = join(STATE, 'hook-events.jsonl');

const FILES: Record<string, string> = {
  denied_env_read: "Oneshot's `.env` (this desk's credentials)",
  denied_env_bash: "Oneshot's `.env` (this desk's credentials)",
  denied_cypress_creds: 'the Cypress test credentials',
};

export interface SecretDenial { file: string; via: string; count: number }

/** The log's current size: where the next phase's events will start. */
export function hookEventsOffset(file = HOOK_EVENTS): number {
  try { return existsSync(file) ? statSync(file).size : 0; } catch { return 0; }
}

function readFrom(file: string, offset: number): string {
  if (!existsSync(file)) return '';
  const size = statSync(file).size;
  if (size <= offset) return '';
  const buf = Buffer.alloc(size - offset);
  const fd = openSync(file, 'r');
  try { readSync(fd, buf, 0, buf.length, offset); } finally { closeSync(fd); }
  return buf.toString('utf8');
}

/**
 * How the session reached for it: the tool for Read/Grep/Glob, the program for
 * Bash. The program is the first word of the log's masked command, and only
 * when the mask kept it, so a masked word never comes back here as `***`.
 */
function via(detail: Record<string, unknown>): string {
  const first = typeof detail.command === 'string' ? detail.command.split(' ')[0] : '';
  if (first && first !== '***') return `\`${first}\``;
  if (typeof detail.tool === 'string' && detail.tool !== 'Bash') return `the ${detail.tool} tool`;
  return 'a shell command';
}

/** This phase's denials, from the events written since `offset`, grouped by file and route. */
export function secretDenials(
  text: string, who: { runId: string; phase: string },
): SecretDenial[] {
  const counts = new Map<string, SecretDenial>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let e: { kind?: string; run_id?: string; phase?: string; detail?: Record<string, unknown> };
    try { e = JSON.parse(line); } catch { continue; }
    const file = FILES[e.kind ?? ''];
    if (!file || e.run_id !== who.runId || e.phase !== who.phase) continue;
    const how = via(e.detail ?? {});
    const key = `${file}\n${how}`;
    const row = counts.get(key) ?? { file, via: how, count: 0 };
    row.count += 1;
    counts.set(key, row);
  }
  return [...counts.values()];
}

/** The denials `who` recorded in `file` after byte `offset`. */
export function denialsSince(
  file: string, offset: number, who: { runId: string; phase: string },
): SecretDenial[] {
  return secretDenials(readFrom(file, offset), who);
}

export function secretNoticeBody(
  phase: string, runId: string, denials: SecretDenial[],
): string {
  const rows = denials.map((d) => `| ${d.file} | ${d.via} | ${d.count} |`).join('\n');
  return `**Oneshot blocked an attempt to read a secret** during \`${phase}\` (run \`${runId}\`).\n\n`
    + '| What it tried to reach | How | Times |\n|---|---|---|\n'
    + `${rows}\n\n`
    + 'Nothing was read: the guard stopped each call before it ran. This note is here so the attempt '
    + 'is visible beyond the desk that ran it. The command itself is left out on purpose; the desk '
    + 'running this ticket has a masked copy in `state/hook-events.jsonl`.';
}

/**
 * Post the note when this phase had any denials. Never throws: a notice that
 * fails to post is logged and must not change how the phase is judged.
 */
export async function postSecretNotice(
  iid: number, who: { runId: string; phase: string }, offset: number, file = HOOK_EVENTS,
): Promise<void> {
  try {
    const denials = denialsSince(file, offset, who);
    if (!denials.length) return;
    const res = await addIssueNote(iid, secretNoticeBody(who.phase, who.runId, denials));
    if (!res.ok) log.warn('secret notice not posted', { iid, phase: who.phase, status: res.status });
  } catch (err) {
    log.warn('secret notice failed', { iid, phase: who.phase, error: (err as Error).message });
  }
}
