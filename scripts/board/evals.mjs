/**
 * Grader records, as rows: one per graded round.
 *
 * The conductor runs two deterministic graders over a run's own artifacts and keeps
 * their verdicts in the run dir (src/lib/designeval.ts, src/lib/verifyeval.ts):
 *
 *   design-eval.json  every file the design request shows the reviewer, checked before
 *                     the request posts (attached / covered pass; the rest is missing)
 *   verify-eval.json  verify.json graded for honesty — every case a real case from the
 *                     pinned list, every case with an evidence line
 *
 * Both are `{ iid, rounds: [...] }`, appended per grading. A round is a row keyed by
 * its index, so a record that grows re-sends only what is new, and a round once
 * written is never rewritten by a later one. The grader-specific payload rides in
 * `detail` (jsonb): the design checks, or the verify issues and dropped orphan ids.
 * The board folds those into the verdict it shows; nothing here interprets them.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const GRADERS = [
  { grader: 'design', file: 'design-eval.json' },
  { grader: 'verify', file: 'verify-eval.json' },
];

const str = (v) => (typeof v === 'string' ? v : v == null ? null : String(v));
const int = (v) => (Number.isInteger(v) ? v : Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);
const list = (v) => (Array.isArray(v) ? v : []);
/** An ISO timestamp, or null when the round carries none we can read. */
const iso = (v) => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : null;
};

/** The record's rounds, or none when the file is not a record. The grader writes this file alone. */
function readRecord(file) {
  if (!existsSync(file)) return null;
  try {
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    return rec && Array.isArray(rec.rounds) ? rec : null;
  } catch { return null; }
}

/** What the board keeps of a round beyond the verdict, per grader. Unknown fields are dropped. */
function detailOf(grader, r) {
  if (grader === 'design') {
    return {
      files: list(r.files).filter((f) => f && typeof f === 'object').map((f) => ({
        file: str(f.file) ?? '', owner: str(f.owner) ?? '', kind: str(f.kind) ?? '', status: str(f.status) ?? '',
      })),
    };
  }
  return {
    issues: list(r.issues).filter((i) => i && typeof i === 'object').map((i) => ({
      id: str(i.id) ?? '', kind: str(i.kind) ?? '', detail: (str(i.detail) ?? '').slice(0, 2000),
    })),
    droppedOrphans: list(r.droppedOrphans).map(str).filter(Boolean),
  };
}

/** Pure: the rows of one grader's record for a run. */
export function evalRows(grader, record, journal, operatorId) {
  if (!record || !journal?.runId) return [];
  return list(record.rounds).filter((r) => r && typeof r === 'object').map((r, i) => ({
    id: `${journal.runId}:${grader}:${i}`,
    run_id: journal.runId,
    ticket_iid: journal.iid,
    grader,
    round: i,
    attempt: int(r.attempt),
    at: iso(r.at),
    pass: r.pass === true,
    unresolved: r.unresolved === true,
    detail: detailOf(grader, r),
    operator_id: operatorId,
  }));
}

/**
 * Every grader row of a run. The records live beside run.json; `artifacts/` is tried
 * second, the way the evidence manifests are, so a record moved there still ships.
 */
export function evalsFor(runDir, journal, operatorId) {
  if (!journal?.runId) return [];
  const out = [];
  for (const { grader, file } of GRADERS) {
    const rec = readRecord(join(runDir, file)) ?? readRecord(join(runDir, 'artifacts', file));
    out.push(...evalRows(grader, rec, journal, operatorId));
  }
  return out;
}
