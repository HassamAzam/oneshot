/**
 * The run journal: `state/runs/<iid>/`.
 *
 * This is the handoff medium between phases and the reason runs are replayable.
 * A phase receives the ARTIFACTS of earlier phases — never their transcripts —
 * so context grows in kilobytes rather than conversation turns, and re-entering
 * a run at phase 8 costs nothing for phases 0-7.
 *
 * Layout:
 *   state/runs/<iid>/run.json         the journal (phases, laps, outcomes)
 *   state/runs/<iid>/<phase>.json     one phase's structured output
 *   state/runs/<iid>/artifacts/       screenshots, mp4, reports
 *   state/runs/<iid>/transcripts/     per-phase JSONL — the content record
 *   state/runs/<iid>/scratch/         reaped on teardown
 *
 * A ticket has ONE run directory, keyed by iid rather than by run id, because
 * that is what makes resumption a lookup instead of a search. A ticket that
 * comes back for a second run therefore has its finished directory moved aside
 * (`archiveRun`) rather than merged into — two runs' phase records in one
 * journal would make every lap counter and every resume check lie.
 */
import {
  cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { STATE, artifactDir, runDir } from './config.js';
import { oneshotSha } from './version.js';
import type { MrFeedbackLedger } from '../mrfeedback/types.js';

const RUNS_ARCHIVE = join(STATE, 'runs-archive');

export interface PhaseRecord {
  phase: string;
  lap: number;
  /**
   * 'infra' is a failure of the MACHINERY, not a verdict about the work: a
   * conductor cancellation, a session killed by a signal, a wall-clock
   * timeout. It is separated from 'failed' because the two want opposite
   * responses — a verdict means the work is wrong and the run should cycle
   * back to `implement` and try again differently, while an infra death means
   * the phase never got to say anything and should simply be re-attempted as
   * it was. Conflating them is how a run spends its cycle budget on deaths
   * that produced no findings, then blocks on the bookkeeping rather than on
   * anything wrong with the ticket.
   *
   * 'parked' is neither: the phase is waiting on a person (a Review ticket's
   * MR awaiting a human merge). It is not a verdict, so it spends no lap and is
   * never mistaken for the block a remediation should repair — and it is not a
   * success, so a resumed run still re-enters the phase to check again.
   */
  status: 'ok' | 'failed' | 'infra' | 'skipped' | 'refused' | 'warned' | 'parked';
  startedAt: number;
  endedAt: number;
  model?: string;
  turns?: number;
  weighted?: number;
  sessionId?: string;
  error?: string;
  /**
   * The Oneshot commit that ran this phase — `<sha>`, `<sha>-dirty`, or absent
   * on a record written before this existed or outside a git checkout.
   *
   * Per phase rather than per run because a run spans a `git pull`: the commit
   * that wrote the test cases is routinely not the one that merged, and the
   * escaped-defect eval attributes a miss to whichever phase should have caught
   * it. See lib/version.ts for why a dirty tree counts as a different version.
   */
  oneshot?: string;
}

/**
 * One conductor-side attempt at clearing a block without a person.
 *
 * Kept on the journal rather than only in an artifact because it is HISTORY,
 * not a handoff: the artifact is overwritten by the next attempt, and the two
 * facts that matter later — how many attempts this run has already spent, and
 * whether it has already tried this exact block — are counts over the whole
 * run. It is also the record of what was changed OUTSIDE the worktree, which
 * is the part nothing else in this system would otherwise remember.
 */
export interface Remediation {
  /** The phase whose failure was about to end the run. */
  phase: string;
  /** The blocked reason, verbatim — the dedupe key, with `phase`. */
  reason: string;
  category: string;
  fixed: boolean;
  /** Every change made, precise enough to undo by hand. */
  changes: string[];
  at: number;
}

/**
 * One review gate's state — the opt-in `Review` label's pause points.
 *
 * Slack is the primary approval channel (see src/conductor/reviewgate.ts):
 * `requestTs` is the "since" marker, and it names a Slack message now rather
 * than a GitLab note. Null means the run still owes a fresh request in the
 * ticket's Slack thread (armed the next time the gate is checked); non-null
 * means a request is standing there and the gate is polling the ticket's
 * comments for a reply newer than it. `feedback` accumulates every
 * non-`approved` reply, oldest first, uncapped — the whole point is no limit
 * on how many rounds a reviewer gets.
 *
 * `requestNoteId` is the GitLab note id of the standing request and is the
 * live watermark; `requestTs` is the Slack thread ts this gate used to arm
 * with, kept only so a journal written before the gates moved to GitLab still
 * parses. A run mid-flight across that change has a `requestTs` and no
 * `requestNoteId`, which reads as "not yet armed" and simply re-asks on the
 * ticket — the one safe interpretation, since the two ids are not
 * interchangeable and comparing a note id against a Slack ts would match
 * nothing forever.
 */
export interface ReviewGateState {
  requestTs: string | null;
  requestNoteId?: number | null;
  approved: boolean;
  feedback: string[];
  /**
   * Digest of the artifact that was approved, stamped when the sign-off lands.
   *
   * `approved: true` on its own records THAT a human approved, never WHAT. The
   * design gate is armed by `!designApproval?.approved` and so runs exactly
   * once; anything that rewrites design.json afterwards inherits the sign-off
   * silently, and `ui-evidence` then tells the reviewer "a human approved these
   * screens before the code was written" about screens nobody saw.
   *
   * ABSENT means an approval recorded before this field existed. Those are
   * treated as matching -- see `approvalCovers()`. Re-arming every in-flight
   * run's gate on upgrade would be a worse bug than the one this closes.
   */
  approvedDigest?: string;
  /**
   * Digest of the artifact the standing request SHOWED, stamped when it posts.
   *
   * The approval is read off that request's replies some ticks later, and the
   * artifact can be rewritten in between -- a remediation resume or a forced
   * re-run of the phase. Digesting the artifact on the tick that sees the
   * `approved` would stamp the rewrite with a sign-off given for what the
   * request showed, and the drift `approvedDigest` exists to catch would be
   * invisible from then on. ABSENT means a request posted before this field
   * existed -- see `requestCovers()`.
   */
  requestedDigest?: string;
}

/**
 * A stable digest of whatever a gate approved.
 *
 * Key order in the artifact is an accident of how the phase serialised it, not
 * a change a reviewer could see, so keys are sorted before hashing. Truncated
 * because this is drift detection between two local values, not a security
 * boundary.
 */
export function gateSubjectDigest(value: unknown): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
          .map(([k, val]) => [k, stable(val)]),
      );
    }
    return v;
  };
  return createHash('sha256').update(JSON.stringify(stable(value) ?? null)).digest('hex').slice(0, 16);
}

/**
 * Whether a recorded approval still covers `subject`.
 *
 * True when the gate never approved anything (the caller decides what an
 * unapproved gate means), when no digest was stamped (pre-upgrade approvals),
 * or when the digest still matches. False only on a PROVEN mismatch.
 */
export function approvalCovers(state: ReviewGateState | undefined, subject: unknown): boolean {
  if (!state?.approved) return true;
  if (!state.approvedDigest) return true;
  return state.approvedDigest === gateSubjectDigest(subject);
}

/**
 * Whether the standing request still shows `subject`.
 *
 * True when nothing is standing, when the gate tracks no subject, or when the
 * request predates `requestedDigest`. False only on a PROVEN mismatch, which
 * means a reply on that request is a verdict on something else and the gate
 * has to ask again.
 */
export function requestCovers(state: ReviewGateState, subject: unknown): boolean {
  if (state.requestNoteId == null) return true;
  if (subject === undefined || !state.requestedDigest) return true;
  return state.requestedDigest === gateSubjectDigest(subject);
}

/**
 * The digest an approval landing on `state`'s request is stamped with: what
 * the request showed, never what the artifact holds by the time the reply is
 * read. A request posted before `requestedDigest` existed falls back to the
 * current artifact, the same upgrade allowance `approvalCovers()` makes.
 */
export function approvedDigestFor(state: ReviewGateState, subject: unknown): string | undefined {
  if (subject === undefined) return undefined;
  return state.requestedDigest ?? gateSubjectDigest(subject);
}

export interface DesignHtmlRepair {
  attempts: number;
  missing: string[];
  pending: boolean;
}

export interface RunJournal {
  runId: string;
  iid: number;
  /**
   * Which GitLab project the run belongs to: repoKey(GITLAB_REPO_URL),
   * `<host>/<group>/<project>` lower-cased. The directory is keyed by iid
   * alone, and iids are only unique within a project — so after the URL moves
   * to another project, issue #237's journal would otherwise be resumed for the
   * new project's #237, worktree, MR iid and all. See journalproject.ts.
   * Absent on journals written before it existed.
   */
  project?: string;
  title: string;
  url: string;
  createdAt: number;
  /**
   * 'parked' is an opt-in-only, human-caused wait — the Review label's three
   * pause points (plan approval, test-case approval, merge), the Design
   * label's design-approval pause, and nothing else ever produces it. Unlike 'blocked' it swaps no label and alerts
   * nobody: the ticket keeps carrying the entry label throughout, so the next
   * tick's scan re-claims it and re-checks for a reply exactly like an
   * ordinary resumption. See src/conductor/reviewgate.ts.
   */
  status: 'running' | 'blocked' | 'done' | 'aborted' | 'parked';
  /**
   * True when the ticket carried the `Review` label the last time its
   * labels were read (at the top of `runTicket`). Read by the pure-code
   * `merge` phase, which has no ticket object of its own, to decide whether
   * to apply the approvals/pipeline pre-check. Re-derived every run (fresh
   * and resumed), so adding or removing the label between conductor restarts
   * takes effect on the next claim.
   */
  reviewMode?: boolean;
  /**
   * The review gates the green zone lifted on this run
   * (src/conductor/zoneguard.ts), each announced once. Latched here rather
   * than in memory because a parked run re-enters runTicket every tick, and
   * a lift announced per pass wrote one event per tick for as long as the
   * park lasted.
   */
  liftedGates?: Array<'plan' | 'testcases'>;
  /** Plan-approval gate state (Review label, between `plan` and `implement`). */
  /**
   * Design approval gate state (the `Design` label, between `design` and
   * `plan`). Unlike the two above, this gate is armed by its OWN label rather
   * than by `Review`/`reviewAllRuns`/guarded paths: a ticket asking for a
   * design round is asking for exactly this pause, and it should get it
   * whatever the code-review posture happens to be.
   */
  designApproval?: ReviewGateState;
  /**
   * What the design request is missing, found before it was posted. `pending`
   * while the run is back in `design` producing it; cleared once the request
   * is posted, so the next request gets its own repair.
   */
  designHtmlRepair?: DesignHtmlRepair;
  planApproval?: ReviewGateState;
  /** Test-case approval gate state (Review label, between `testcases` and `review`). */
  testcasesApproval?: ReviewGateState;
  /**
   * Not a Bug confirmation gate state (between `research` and the phase after
   * it). Armed only when research could not reproduce a reported bug: a QA
   * reviewer's `approved` labels the ticket Not a Bug and stops the run; any
   * other reply is fed back into a fresh `research` that reproduces again.
   */
  notABugApproval?: ReviewGateState;
  /**
   * Verify-case QA gate state (armed only when `verify` has cycled through
   * `implement` its full `maxLaps` and still records failing cases). A QA
   * reviewer classifies each still-failing case — skip, invalid, expected
   * behaviour or pre-existing — and the gate resolves once every failing case
   * carries a directive, after which verify completes rather than blocking.
   */
  verifyCasesApproval?: ReviewGateState;
  /**
   * The QA verdicts that resolved the verify-case gate, kept so the MR note can
   * list who decided what and why (the audit the gate exists to leave). One
   * entry per case the gate resolved; `issueIid` is set only on `pre-existing`,
   * the case that split off its own tracked bug.
   */
  verifyCaseDecisions?: Array<{
    caseId: string;
    verdict: 'skip' | 'invalid' | 'expected' | 'pre-existing' | 'missing-steps' | 'confirmed';
    by: string; note?: string; issueIid?: number;
  }>;
  /**
   * Per-case state for the `confirmed` verdict — QA calling a still-failing case
   * a real bug that belongs to this ticket.
   *
   * `rounds` is why it is counted rather than a flag: `confirmed` is the only
   * verdict that buys more work instead of settling the case, so without a count
   * a reviewer and `implement` could trade rounds until the run's budget is
   * gone. `capNoted` keeps the "that budget is spent" comment to one posting
   * rather than one per poll.
   */
  verifyConfirmed?: Record<string, { rounds: number; lastNoteId?: number; capNoted?: boolean }>;
  /**
   * When the most recent `confirmed` verdict was applied. `failedLapsOf` counts
   * from it, which is what hands verify a fresh lap budget — the laps it already
   * spent were spent before anyone had said the failure was real.
   */
  verifyConfirmedAt?: number;
  /**
   * The `missing-steps` route's per-case state. When QA says a still-failing
   * case's steps are incomplete, the gate posts the steps verify followed and
   * records the note id here; a QA reply after it is read as the corrected
   * steps. `rerunDone` is set once that case has been re-executed with the
   * corrected steps, so a case that still fails afterwards needs a terminal
   * verdict rather than looping the same correction.
   */
  verifyMissingSteps?: Record<string, { oursNoteId: number; rerunDone?: boolean }>;
  /**
   * Case ids the NEXT verify run is scoped to — set when QA supplied corrected
   * steps for a `missing-steps` case, cleared once that scoped run's results are
   * merged back into verify.json. A scoped verify re-runs only these cases (no
   * code changed), and the rest keep their prior results.
   */
  verifyRescopeCases?: string[];
  /**
   * The verify-eval finding handed to a scoped re-run as feedback, set and
   * cleared alongside `verifyRescopeCases`. When present the scoped verify
   * prompt explains the re-run in the eval's words (a `pre-existing` label
   * missing its proof) rather than QA's "corrected steps".
   */
  verifyEvalFeedback?: string;
  /**
   * When the `merge` phase last asked GitLab whether a human has merged the
   * MR. A Review-labelled ticket is never merged by Oneshot, so this phase is
   * a wait, not an action, and re-asking on every --follow tick is pure noise.
   * Stamped on each real check; a tick inside MERGE_POLL_MS parks without
   * touching the network.
   */
  humanMergeCheckAt?: number;
  branch?: string;
  /**
   * The immutable fork-point commit the run branched from (merge-base with the
   * base branch). `publish` pins the plan's file links to this SHA so they show
   * the exact code the plan was written against and never drift as the branch
   * moves. Absent on journals written before it existed, and on resumed runs
   * whose worktree predates it — the plan then renders file paths without links.
   */
  baseSha?: string;
  worktree?: string;
  port?: number;
  mrIid?: number;
  mrUrl?: string;
  mergedSha?: string;
  /**
   * The Oneshot commit that MERGED this ticket, stamped when the merge lands.
   * `phases[].oneshot` is the authority on what produced each artifact; this is
   * the cheap key an eval buckets a shipped ticket by, and it differing from an
   * earlier phase's stamp is the signal that the run straddled an upgrade.
   */
  oneshotSha?: string;
  blockedWhy?: string;
  /**
   * The phase the run stopped at, recorded for EVERY terminal status rather
   * than only for a block.
   *
   * `blockedWhy` alone answers "why" but never "where", and the two together
   * are what makes a stopped run legible without opening the journal and
   * reading the phase array by eye — which is the only way it could be
   * answered before. Set for aborted and parked runs too, because "yielded the
   * claim" and "waiting on a human merge" are just as much things somebody has
   * to be able to see at a glance.
   */
  stoppedPhase?: string;
  /** When the run reached its terminal status, whatever that status was. */
  stoppedAt?: number;
  /**
   * When the run was blocked. A block is a request for a human, so a resume
   * that ignores it just burns the same budget on the same failure — the
   * conductor honours a cooldown against this stamp before it re-claims.
   */
  blockedAt?: number;
  /**
   * This run's claim note on the ticket — the cross-machine claim (lib/
   * claims.ts). Kept so a losing claim can be taken back off the ticket, and
   * so a finished run can tidy its own. Absent on a resume whose note the
   * previous conductor posted; the protocol re-asserts by run id, not by note id.
   */
  claimNoteId?: number;
  /** Publication keys already posted to GitLab — see lib/publish.ts. */
  published?: string[];
  /**
   * Note id GitLab assigned each published key, so a later note can link the
   * exact comment (e.g. the plan gate linking the plan note) rather than a
   * fragile "see the comment above". Absent for keys posted under DRY_RUN.
   */
  publishedNotes?: Record<string, number>;
  slackTs?: string;
  phases: PhaseRecord[];
  /** Blocks this run diagnosed and tried to clear by itself, oldest first. */
  remediations?: Remediation[];
  /** MR review-feedback rounds and per-thread watermarks — see src/mrfeedback. */
  mrFeedback?: MrFeedbackLedger;
}

function journalPath(iid: number): string {
  return join(runDir(iid), 'run.json');
}

export function ensureRunDirs(iid: number): void {
  for (const d of ['', 'artifacts', 'transcripts', 'scratch']) {
    mkdirSync(d ? join(runDir(iid), d) : runDir(iid), { recursive: true });
  }
}

export function readJournal(iid: number): RunJournal | null {
  const p = journalPath(iid);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as RunJournal;
  } catch {
    return null;
  }
}

export function writeJournal(j: RunJournal): void {
  ensureRunDirs(j.iid);
  writeFileSync(journalPath(j.iid), `${JSON.stringify(j, null, 2)}\n`);
}

export function updateJournal(iid: number, patch: Partial<RunJournal>): RunJournal | null {
  const j = readJournal(iid);
  if (!j) return null;
  Object.assign(j, patch);
  writeJournal(j);
  return j;
}

export function recordPhase(iid: number, rec: PhaseRecord): void {
  const j = readJournal(iid);
  if (!j) return;
  // Stamped HERE, in the single writer, rather than at the eight call sites: a
  // phase that forgot to pass it would be indistinguishable from one run by an
  // unknown version, and the eval would silently drop it.
  const oneshot = rec.oneshot ?? oneshotSha();
  j.phases.push(oneshot ? { ...rec, oneshot } : rec);
  writeJournal(j);
}

/**
 * Append a remediation attempt, whatever it concluded.
 *
 * A refused or useless attempt is recorded exactly like a successful one: the
 * budget was spent either way, and an attempt that is not on the journal is an
 * attempt the run is free to repeat.
 */
export function recordRemediation(iid: number, rec: Remediation): void {
  const j = readJournal(iid);
  if (!j) return;
  j.remediations = [...(j.remediations ?? []), rec];
  writeJournal(j);
}

/** How many times a phase has already run in this run — the lap counter. */
export function lapsOf(iid: number, phase: string): number {
  const j = readJournal(iid);
  if (!j) return 0;
  return j.phases.filter((p) => p.phase === phase).length;
}

/**
 * How many laps of a phase actually FAILED.
 *
 * Distinct from lapsOf: retry and cycle budgets are spent by failures, and a
 * phase that ran three times because an earlier phase cycled back to it has not
 * spent any of its own. Counting all laps would strand a run that was doing
 * exactly what it was told to.
 *
 * `since` (epoch ms) counts only laps started at or after it: an MR review
 * round gives review and verify a fresh budget, so failures from before the
 * round must not spend it.
 */
export function failedLapsOf(iid: number, phase: string, since = 0): number {
  const j = readJournal(iid);
  if (!j) return 0;
  // 'infra' is deliberately not counted. A phase cancelled by the conductor or
  // killed by a signal never reached a verdict, so charging it a lap spends the
  // budget for revising the work on an attempt that never assessed any.
  return j.phases.filter((p) => p.phase === phase && p.status === 'failed' && p.startedAt >= since).length;
}

/**
 * How many times this phase has died of infrastructure at its current lap.
 *
 * Bounded separately from laps so an infra retry cannot loop forever: a phase
 * that times out every single attempt is not an infra blip, it is a phase whose
 * budget or workload is wrong, and past the cap it degrades to the ordinary
 * onFail policy so a person still hears about it.
 */
export function infraAttemptsOf(iid: number, phase: string): number {
  const j = readJournal(iid);
  return j ? trailingInfraDeaths(j.phases, phase) : 0;
}

/**
 * Consecutive infra deaths at the end of this phase's own history.
 *
 * Counted since the phase last reached any verdict (ok, warned, failed…),
 * not over the whole run: a phase that hung twice last night and then ran
 * cleanly has not used up today's re-attempts. Records of other phases in
 * between do not break the streak.
 */
export function trailingInfraDeaths(phases: Array<{ phase: string; status: string }>, phase: string): number {
  let n = 0;
  for (let i = phases.length - 1; i >= 0; i--) {
    const p = phases[i]!;
    if (p.phase !== phase) continue;
    if (p.status !== 'infra') break;
    n += 1;
  }
  return n;
}

/** True if the phase completed successfully at any lap — the resume check. */
export function phaseSucceeded(iid: number, phase: string): boolean {
  const j = readJournal(iid);
  if (!j) return false;
  return j.phases.some((p) => p.phase === phase && (p.status === 'ok' || p.status === 'warned'));
}

/**
 * Is this phase DONE WITH — succeeded, or settled some other way?
 *
 * Distinct from phaseSucceeded() on purpose, and the distinction is the whole
 * point of having two. A gate asking "did plan actually produce a plan" must
 * never accept 'skipped'; the run loop asking "do I still owe this phase a turn"
 * must, because 'skipped' is the answer a phase's own `onFail: 'skip'` policy
 * already gave. runner.ts's KEPT_STATUSES says so outright — "a decision the run
 * already made rather than a failure to retry" — and then shouldSkip() consulted
 * phaseSucceeded(), which reports 'skipped' as not-yet-done. The two disagreed,
 * and the loop believed the second one.
 *
 * Observed on ticket 256: `recall` (onFail 'skip', maxTurns 20) hit its cap and
 * was recorded 'skipped'. The run carried on, research and plan both finished,
 * the run PARKED at the plan gate — and then recall ran again at lap 1, after
 * the two phases that consume its artifact, and rewrote recall.json with a
 * summary of this run's own plan. A phase whose job is to bring PRIOR context
 * into a run had recorded the run's own output as prior context.
 */
export function phaseSettled(iid: number, phase: string): boolean {
  const j = readJournal(iid);
  if (!j) return false;
  return j.phases.some(
    (p) => p.phase === phase
      && (p.status === 'ok' || p.status === 'warned' || p.status === 'skipped'),
  );
}

/**
 * Move a finished run's directory to state/runs-archive/<iid>-<runId>.
 *
 * Called when a ticket carrying a COMPLETED journal is claimed again — a
 * re-labelled ticket is a new run, not a continuation of the one that already
 * shipped. Nothing is deleted: the previous run's journal, artifacts and
 * transcripts are the record of what was delivered last time, and the recall
 * phase is not the only thing that may want to read them.
 */
export function archiveRun(iid: number, runId: string): string | null {
  const from = runDir(iid);
  if (!existsSync(from)) return null;
  mkdirSync(RUNS_ARCHIVE, { recursive: true });

  let to = join(RUNS_ARCHIVE, `${iid}-${runId}`);
  if (existsSync(to)) to = `${to}-${Date.now().toString(36)}`;

  try {
    renameSync(from, to);
  } catch {
    // Rename fails across filesystems, which state/ on an external volume is.
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
  return to;
}

// ------------------------------------------------------------------ artifacts

export function artifactPath(iid: number, name: string): string {
  return join(runDir(iid), name);
}

export function writeArtifact(iid: number, name: string, data: unknown): string {
  ensureRunDirs(iid);
  const p = artifactPath(iid, name);
  writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`);
  return p;
}

export function readArtifact<T = unknown>(iid: number, name: string): T | null {
  const p = artifactPath(iid, name);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function transcriptPath(iid: number, phase: string, lap: number): string {
  ensureRunDirs(iid);
  return join(runDir(iid), 'transcripts', `${phase}-lap${lap}.jsonl`);
}

export function artifactsDirFor(iid: number): string {
  ensureRunDirs(iid);
  return artifactDir(iid);
}

/**
 * Teardown. Removes only what is regenerable.
 *
 * Deliberately KEPT: the journal (what happened), phase artifacts (the
 * decisions), transcripts (the content record), and artifacts/ (screenshots,
 * video). Those are the run's value; scratch is not.
 */
export function reapScratch(iid: number): void {
  try {
    rmSync(join(runDir(iid), 'scratch'), { recursive: true, force: true });
  } catch { /* already gone */ }
}
