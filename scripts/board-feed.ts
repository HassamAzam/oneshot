/**
 * `tsx scripts/board-feed.ts <command> [args]` — what the Oneshot board shows, read the way
 * the old dashboard read it.
 *
 * The board (github.com/HassamAzam/oneshot-board) is the one operator UI on the server. It
 * runs this script per request and draws the answer, so the fleet view, a run's conductor
 * view, the transcript tail, the stats and the full transcript report are still computed by
 * scripts/dashboard/{db,tail}.ts and src/lib/report.ts — nothing is re-implemented there.
 *
 *   fleet [hours]            fleetState(): slots, run window, quota, conductors, runs in flight, waiting, finished
 *   run <iid> [runId]        one run's conductor view: runDetail(), the transcript tail, whether a report exists
 *   tail <iid>               the newest transcript's tail
 *   stats [days]             stats() over state/oneshot.db
 *   report <iid> [archived]  the full transcript report as HTML; an archived run's report.html
 *
 * The answer is one line on stdout, `@@FEED@@ <json>`, so a module that logs on import cannot
 * corrupt it. ONESHOT_ENV_FILE (the server's /etc/oneshot/oneshot.env) is loaded before any
 * Oneshot module is imported, because config.ts reads the environment as it loads. Read-only:
 * state/oneshot.db is opened read-only by db.ts, and nothing here writes to state/.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config as loadEnvFile } from 'dotenv';

export const MARK = '@@FEED@@';
/** An archive directory name as the conductor writes it: no separators, no dot-dot. */
export const SAFE_ARCHIVE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type Command =
  | { cmd: 'fleet'; hours: number | null }
  | { cmd: 'run'; iid: number; runId: string | null }
  | { cmd: 'tail'; iid: number }
  | { cmd: 'stats'; days: number | null }
  | { cmd: 'report'; iid: number; archived: string | null };

const iidOf = (raw: string | undefined): number => {
  if (!raw || !/^\d{1,9}$/.test(raw) || Number(raw) <= 0) throw new Error(`not a ticket number: ${raw ?? '(none)'}`);
  return Number(raw);
};
const numOr = (raw: string | undefined): number | null => (raw && /^\d{1,6}$/.test(raw) ? Number(raw) : null);

/** argv after the script name → a command, or an error naming what was wrong. */
export function parse(argv: string[]): Command {
  const [cmd, a, b] = argv;
  switch (cmd) {
    case 'fleet': return { cmd, hours: numOr(a) };
    case 'run': return { cmd, iid: iidOf(a), runId: b && /^[A-Za-z0-9._-]{1,80}$/.test(b) ? b : null };
    case 'tail': return { cmd, iid: iidOf(a) };
    case 'stats': return { cmd, days: numOr(a) };
    case 'report': {
      if (b !== undefined && b !== '' && !SAFE_ARCHIVE.test(b)) throw new Error('bad archive name');
      return { cmd, iid: iidOf(a), archived: b || null };
    }
    default: throw new Error(`unknown command: ${cmd ?? '(none)'} — fleet | run | tail | stats | report`);
  }
}

/** Runs one command against this checkout's state/ and returns what the board draws. */
export async function answer(c: Command): Promise<unknown> {
  const { RUNS, STATE } = await import('../src/lib/config.js');
  const db = await import('./dashboard/db.js');
  switch (c.cmd) {
    case 'fleet': return db.fleetState(c.hours ?? db.HISTORY_HOURS);
    case 'stats': return db.stats(c.days ?? 30);
    case 'tail': return (await import('./dashboard/tail.js')).tail(c.iid);
    case 'run': {
      const { readJournal } = await import('../src/lib/artifacts.js');
      const { tail } = await import('./dashboard/tail.js');
      const detail = db.runDetail(c.iid, c.runId);
      const live = existsSync(join(RUNS, String(c.iid)));
      if (!detail) return { detail: null, tail: null, hasReport: live };
      // The journal and its transcripts describe only the ticket's current run.
      const current = readJournal(c.iid)?.runId === detail.run.runId;
      return { detail, tail: current ? tail(c.iid) : null, hasReport: current && live };
    }
    case 'report': {
      if (c.archived) {
        const html = join(STATE, 'runs-archive', c.archived, 'report.html');
        if (!c.archived.startsWith(`${c.iid}-`) || !existsSync(join(STATE, 'runs-archive', c.archived, 'run.json'))) {
          return { code: 404, html: '' };
        }
        return existsSync(html)
          ? { code: 200, html: readFileSync(html, 'utf8') }
          : { code: 200, html: '<!doctype html><meta charset=utf-8><p style="font:14px sans-serif">This run was archived before reports existed.</p>' };
      }
      const { buildReportModel, renderHtml } = await import('../src/lib/report.js');
      const model = buildReportModel(c.iid);
      return model ? { code: 200, html: renderHtml(model) } : { code: 404, html: '' };
    }
  }
}

async function main(): Promise<void> {
  const envFile = process.env.ONESHOT_ENV_FILE;
  if (envFile && existsSync(envFile)) loadEnvFile({ path: envFile, quiet: true });
  try {
    const data = await answer(parse(process.argv.slice(2)));
    process.stdout.write(`\n${MARK} ${JSON.stringify({ ok: true, data })}\n`);
  } catch (err) {
    process.stdout.write(`\n${MARK} ${JSON.stringify({ ok: false, error: (err as Error).message })}\n`);
    process.exitCode = 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(entry)).href; } catch { return false; }
}

if (isMain()) void main();
