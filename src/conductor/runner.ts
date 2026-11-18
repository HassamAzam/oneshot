/**
 * Drive one ticket through the phase graph.
 *
 * This is the orchestrator, and it is deliberately plain TypeScript. It does
 * not think — it schedules, validates, retries and reaps. An LLM runs only
 * inside a phase. Three things fall out of that: there is no conductor context
 * to clear between tickets, control flow can be single-stepped, and the token
 * spend goes to the work rather than to an orchestrator re-reading its own
 * state.
 *
 * The executor is INDEX-BASED rather than a for-of over the phase list, because
 * the interesting control flow all moves backwards. `review` and `verify` both
 * send work back to `implement`, and everything between the target and the
 * failure has to run again on the way forward. A linear loop can express none
 * of that. What the index buys, in order:
 *
 *   forced   — the set of phases that must re-run even though they already
 *              succeeded this run. A cycle populates it; a resume respects it.
 *   retry    — re-enter the same index while the phase's own failed laps are
 *              inside its budget.
 *   cycle    — jump the index back to cycleTo, forcing everything in between.
 *   group    — consecutive phases sharing a `group` are dispatched together and
 *              then reconciled strictly in phase order, so concurrency changes
 *              the wall clock and never the semantics.
 *
 * Two things are asserted here rather than believed. A ticket is driven only
 * by the conductor that can prove it owns the run — on a resumption as much as
 * on a fresh claim, since a live run and an abandoned one both read 'running'
 * from a journal. And a check phase's own account of itself is not evidence:
 * `verify` is overruled when it passed nothing, and `merge` re-derives what
 * `verify` and `review` concluded from their artifacts rather than from their
 * exit status.
 *
 * The Loop ENDS AT THE MERGE. There is no deploy, no QA against a running
 * build and no demo: 'done' means the change is in the base branch and the
 * ticket carries the exit label — and, while the team has the local automation
 * tests on, their trigger label as well (doneLabelSwap). The post-merge mode
 * (src/localtests) takes it from there: it picks the Cypress specs of the
 * modules the change touched, asks QA, runs them and posts the automation
 * report, which is the last thing Oneshot does on a ticket.
 *
 * One thing is attempted rather than surrendered. Most blocks this pipeline
 * hits are not defects in the ticket's code — they are a missing credential, an
 * account without the group a feature is gated behind, a wedged MCP server, a
 * cap. Those are diagnosable, so a blocked stop is offered to the 'remediate'
 * phase before it is allowed to end the run, and a run that heals itself
 * continues from the phase remediation says to resume at.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  DRY_RUN, artifactDir, gitlabUsername, handoffAtMerge, pickupAnyAssignee, pickupLabel, MERGE_POLL_MS, PAUSE, WORK_REPO, WT_ROOT,
  mergeTriggerLabel, modelFor,
  mrFeedbackConfig,
  bugReproductionEnabled, phases, portPool, projectConfig,
  operatorName,
  type PhaseConfig,
} from '../lib/config.js';
import {
  claimMarker, claimNoteBody, isMachineNote, readOwnership, settleMs,
} from '../lib/claims.js';
import { collectTicketDocs } from '../lib/ticketdocs.js';
import {
  currentProjectKey, journalOwner, worktreeToResume, type JournalOwner,
} from '../lib/journalproject.js';
import {
  approvalCovers, archiveRun, artifactPath, ensureRunDirs, failedLapsOf, infraAttemptsOf, lapsOf,
  phaseSucceeded, phaseSettled, readArtifact,
  readJournal, recordPhase, recordRemediation, reapScratch, requestCovers, updateJournal, writeArtifact,
  writeJournal,
  type PhaseRecord, type Remediation, type RunJournal,
} from '../lib/artifacts.js';
import { branchFor, newRunId, worktreeName } from '../lib/ids.js';
import { writeDesignTokens } from '../lib/designtokens.js';
import {
  dropRunDatabase, leasePortFor, leaseWorktree, portHeldBy, reapPortServer, reapWorktree, releasePort,
  seedWorktree, sweepRunDatabases,
} from '../lib/worktrees.js';
import {
  addIssueNote, createIssue, createMergeRequest, deleteIssueNote, findMergeRequests, getIssue, getIssueNote,
  allIssueNotes, issueUrl, mergeRequestUrl, swapLabel, updateMergeRequest, type Issue, type IssueNote,
} from '../lib/gitlab.js';
import { acquirePromotion, releasePromotion, sleep } from '../lib/promotion.js';
import { checkQuota, quotaParked } from '../lib/quota.js';
import { checkTestLogin } from '../lib/testlogin.js';
import {
  claimOwnership, claimTicket, getRun, logEvent, phaseEnd, phaseStart, updateRun,
} from '../lib/db.js';
import { postCard, thread, updateCard, alert, type CardState, type PhaseLine } from '../lib/slack.js';
import {
  declareNotABug, declareReproduced, notABugApprovalRequestBody, notABugDecision, reproAttachments,
  reproductionOf, shotsIn,
} from './reproduction.js';
import { log } from '../lib/log.js';
import { accountActionReason } from '../lib/accountgate.js';
import { exportRun } from '../lib/langfuse.js';
import {
  DESIGN_EVAL_RECORD, appendRound, checkBeforePosting, missingItems, nextRepair, repairDue,
  roundPasses, routeEvidenceHolds, type DesignEvalRecord, type DesignEvalRound,
} from '../lib/designeval.js';
import { writeRunReport } from '../lib/report.js';
import { publishPending } from '../lib/publish.js';
import { syncDrive } from '../lib/drivesync.js';
import { notifyNeedsAction } from '../lib/actionalert.js';
import { startRunApp } from '../lib/appserver.js';
import { runPhase, type PhaseOutput } from './phase.js';
import {
  MAX_VERIFY_EVAL_RETRIES, VERIFY_EVAL_RECORD, appendRound as appendVerifyEvalRound, dropOrphans,
  feedbackNote, gradeVerify, reconcileOrphans, rerunnable,
  type VerifyEvalRecord, type VerifyEvalRound,
} from '../lib/verifyeval.js';
import { schemaFor } from './schemas.js';
import {
  changedFilesBetween, createdUntracked, mergePhase, mrOpenPhase, mrOpenSettled, pushRunBranch, revParse,
  setAsideUncommitted, untrackedFiles,
} from './codephases.js';
import {
  appendEdgeCases, checkApprovalGate, checkVerifyGate, declaredFiles, designApprovalRequestBody,
  MAX_CONFIRMATIONS, rearmGate,
  designApprovedRecordBody, designAttachments, designDeliverableRefusal, designGateApplies, gatesApply,
  type GateAttachment,
  planApprovalRequestBody, planApprovedRecordBody, reviewAllRuns, reviewLabelPresent,
  testcasesApprovalRequestBody, testcasesApprovedRecordBody, triggerLine,
  gateAsked, type GateTrigger,
} from './reviewgate.js';
import {
  branchFiles, loadZoneMap, refusedTicket, zoneBlockReason, zoneCheckDue, zoneGuardApplies, zoneVerdict,
  type ZoneVerdict,
} from './zoneguard.js';
import { isImplemented, promptFor, systemPromptFor, type PromptCtx } from '../phases/prompts.js';
import {
  countsAsFailure, ticketScopeIds, type BaseCheck, type CaseResult, type DesignArtifact, type Ticket, type TestCase,
  type UiSurface,
} from '../phases/types.js';
import {
  activeRound, addressedFeedbackOf, emptyLedger, normaliseItems, phasesOwedByRound, recordAddressed,
  roundsUsed, startRound,
} from '../mrfeedback/ledger.js';
import type { MrFeedbackSignal } from '../mrfeedback/types.js';
import { fixLapsUsed, notReviewed, reviewArtifact, reviewIsIncomplete, reviewSettled } from '../review/ledger.js';
import { isBlocking } from '../review/markers.js';
import { driveReview, type Session } from '../review/loop.js';
import type { FixerOutput, ReviewerOutput } from '../review/types.js';
import { leftOutLine, splitUiCases } from './uicases.js';
import { readReviewLedger, reviewApiFor, reviewThreadsEnabled, writeReviewLedger } from '../review/wire.js';

const exec = promisify(execFile);

/**
 * A Review-labelled ticket whose gates have no Slack to ask in. Blocked, not
 * parked: a park waits for a human reply, and there is no channel here for a
 * human to reply in — so the wait would never end, and the one status that
 * deliberately alerts nobody would be the one that needs somebody.
 */
/**
 * The Not a Bug gate's own `unavailable`. Not GATE_UNAVAILABLE: this gate arms
 * on any ticket research could not reproduce, Review label or not, and what it
 * is missing is a QA list to ask — not Slack.
 */
const NOT_A_BUG_UNAVAILABLE =
  'research could not reproduce this bug, but config/reviewers.json names no QA reviewer to '
  + 'confirm Not a Bug — add one there and unblock, or remove the entry label to drop the ticket';

const GATE_UNAVAILABLE =
  'this ticket carries the Review label, but Slack is not configured (token + channel), so its '
  + 'approval gates have nowhere to ask — configure Slack, or remove the Review label to run '
  + 'this ticket in the ordinary full-auto mode';

/**
 * The verify-case gate's own `unavailable`. Like Not a Bug, it arms on any run
 * (no Review label needed), and what it is missing is a QA list to ask.
 */
const VERIFY_GATE_UNAVAILABLE =
  'verify failed the same case(s) twice through implement and no code change fixed them, but '
  + 'config/reviewers.json names no QA reviewer to decide what each one means — add one there and '
  + 'unblock';

/** The new issue opened when QA classifies a still-failing verify case as pre-existing. */
function preExistingIssueBody(parentIid: number, title: string, c: CaseResult): string {
  const ev = (c.evidence ?? '').trim();
  return [
    `Split from the verify run of #${parentIid} (${title}).`,
    '',
    `Verify case **${c.id}** failed, and a QA reviewer classified it **pre-existing** — a real `
    + 'defect this change did not introduce, tracked separately so it does not hold the MR for '
    + `#${parentIid}.`,
    '',
    '### What verify observed',
    '',
    ev || '_No evidence text was recorded on the case._',
    '',
    `_Opened by Oneshot from the verify-case QA gate on #${parentIid}._`,
  ].join('\n');
}

/**
 * Fold a scoped verify re-run's fresh results back over the full pre-scope list.
 *
 * `baseline` is the whole case list as it stood before the re-run; `fresh` is
 * what the scoped session returned (only the rescoped cases are trusted, the
 * rest of `fresh` is ignored). Every baseline case keeps its verdict unless the
 * re-run produced a new one for it, so a one-case re-run cannot erase the cases
 * it did not touch — the bug this exists to prevent. Pure, so it is unit-tested.
 */
export function mergeScopedVerify(
  baseline: CaseResult[], fresh: CaseResult[], scope: Set<string>,
): CaseResult[] {
  const freshById = new Map(fresh.filter((c) => scope.has(c.id)).map((c) => [c.id, c]));
  const merged = baseline.map((c) => freshById.get(c.id) ?? c);
  for (const c of freshById.values()) if (!baseline.some((p) => p.id === c.id)) merged.push(c);
  return merged;
}

/** The audit comment posted on the ticket when the verify-case gate resolves. */
function verifyDecisionsAuditBody(
  decisions: Array<{ caseId: string; verdict: string; by: string; issueIid?: number }>,
): string {
  const word: Record<string, string> = {
    skip: 'skipped', invalid: 'invalid — dropped',
    expected: 'expected behaviour — accepted as a pass', 'pre-existing': 'pre-existing',
    'missing-steps': "re-run with QA's corrected steps",
  };
  const rows = decisions.map(
    (d) => `- **${d.caseId}** — ${word[d.verdict] ?? d.verdict} (QA: ${d.by})${d.issueIid ? ` → #${d.issueIid}` : ''}`,
  );
  return [
    '## Verify completed by QA decision',
    '',
    'After two laps through `implement` the case(s) below still failed, and QA ruled on each so the '
    + 'run could continue to the MR:',
    '',
    ...rows,
    '',
    '_Recorded on the MR for the reviewer. `skip`/`invalid` dropped the case; `expected` accepted it '
    + 'as a pass; `pre-existing` was split into its own bug._',
  ].join('\n');
}

/**
 * How long a block is respected before a re-claim is allowed.
 *
 * A block means the run wants a human. Re-claiming it immediately spends the
 * same budget on the same failure, and the entry label is still on the ticket
 * for exactly as long as it takes someone to look — so the cooldown is what
 * separates "the human fixed it and re-labelled" from "the watcher came round
 * again ninety seconds later".
 */
const BLOCK_COOLDOWN_MS = 60 * 60_000;

/**
 * How many times ONE run may try to heal itself.
 *
 * Two, because the failure mode being bounded is not cost but conviction: an
 * agent asked to remove an obstacle will always find something it can change,
 * and a run that keeps being handed the same block will keep changing things
 * around a cause that was never environmental. Two attempts is enough for the
 * shape this actually takes in practice — one missing credential, then the
 * thing the credential turns out to be gated behind — and short enough that
 * the third failure reaches a person while the diagnosis is still worth
 * reading.
 */
const MAX_REMEDIATIONS = 2;

/**
 * Phase records worth keeping when a phase is re-entered. Deliberately the same
 * set scripts/unblock.ts prunes against, and for the reasons written up there:
 * a succeeded record is what makes a resume cheap, and 'skipped' is a decision
 * the run already made rather than a failure to retry.
 */
const KEPT_STATUSES = new Set<PhaseRecord['status']>(['ok', 'warned', 'skipped']);

export interface RunOutcome {
  runId: string;
  iid: number;
  /**
   * 'refused' is not a failure and never becomes one. It is the answer when
   * another conductor is legitimately driving this ticket, or when a block is
   * still inside its cooldown — nothing was started, nothing was spent, and
   * nothing needs looking at.
   */
  status: 'done' | 'blocked' | 'aborted' | 'refused' | 'parked';
  reason?: string;
}

/**
 * Whether `--follow` should stop on this outcome's refusal rather than check
 * again next tick: one naming an assignee who is not this desk, which only a
 * person changing the ticket can clear. A lost claim race or a block's
 * cooldown clears by waiting.
 */
export function refusalIsFinal(o: RunOutcome): boolean {
  if (o.status !== 'refused') return false;
  return Boolean(o.reason?.includes('assigned to') || o.reason?.includes('GITLAB_USERNAME'));
}

export interface CodePhaseCtx {
  iid: number;
  runId: string;
  journal: RunJournal;
  prior: Record<string, Record<string, unknown> | null>;
}

/**
 * Deterministic phases — merge and close. TypeScript, never a model.
 *
 * Registered here rather than assumed: an unregistered name stops the run. The
 * alternative (treat 'code' as "nothing to do") would let a run skip the merge
 * and still finish labelled Ready For Deployment.
 *
 * These are never skipped by the succeeded-already check that settles session
 * phases: a journal that says "merged" while GitLab says "opened" must lose, so
 * both are idempotent by recheck rather than by memory. What the recheck costs
 * is the phase's own business. `merge` asks GitLab on every pass. `mr-open`
 * asks git first, through CODE_PHASE_SETTLED below, and is stepped over while
 * the branch tip is already on origin and the MR is on record — a parked run
 * is re-entered on every conductor tick, and before that check each tick spent
 * a push, two card updates and a journal lap on a phase with nothing to do.
 */
export const CODE_PHASES: Record<
  string,
  ((ctx: CodePhaseCtx) => Promise<{
    ok: boolean; error?: string; data?: Record<string, unknown>;
    /**
     * Set only by `merge`'s Review-gate pre-check: "not ready yet, try again"
     * rather than an ordinary failure. Distinguished from `!ok` alone so the
     * run can PARK (auto-resumed by the next tick, no label change, no
     * BLOCKED alert) instead of following the phase's onFail policy, which
     * for `merge` is 'blocked' — i.e. Needs Human, which a missing approval
     * or a still-running pipeline is not.
     */
    park?: boolean;
    /** Set only by `merge`: new MR review threads for the runner to triage. */
    feedback?: MrFeedbackSignal;
  }>) | undefined
> = {
  'mr-open': mrOpenPhase,
  merge: mergePhase,
};

/**
 * A code phase's own "nothing left to do" check, consulted before its lap is
 * spent. Absent for `merge` on purpose: only GitLab may answer whether an MR
 * is merged, and the question must be asked on every pass.
 */
export const CODE_PHASE_SETTLED: Record<string, ((ctx: CodePhaseCtx) => boolean) | undefined> = {
  'mr-open': mrOpenSettled,
};

// ------------------------------------------------------------------- the card

function cardLines(j: RunJournal, running: string[]): PhaseLine[] {
  const live = new Set(running);
  return phases()
    .filter((p) => isImplemented(p.name) || Boolean(CODE_PHASES[p.name]))
    // An on-demand phase is not part of the sequence, so showing it 'pending'
    // on every card would advertise a step that is never coming. It appears the
    // moment it has actually run — which is the moment it is worth seeing.
    .filter((p) => !p.onDemand || j.phases.some((r) => r.phase === p.name) || live.has(p.name))
    .map((p): PhaseLine => {
      const recs = j.phases.filter((r) => r.phase === p.name);
      const last = recs[recs.length - 1];
      if (live.has(p.name)) return { phase: p.name, state: 'running' };
      if (!last) return { phase: p.name, state: 'pending' };
      if (last.status === 'ok' || last.status === 'warned') {
        return { phase: p.name, state: 'done', detail: recs.length > 1 ? `${recs.length} laps` : undefined };
      }
      if (last.status === 'skipped') return { phase: p.name, state: 'skipped' };
      if (last.status === 'parked') return { phase: p.name, state: 'waiting' };
      return { phase: p.name, state: 'failed' };
    });
}

function cardState(j: RunJournal, running: string[] = []): CardState {
  return {
    iid: j.iid,
    title: j.title,
    url: j.url,
    lines: cardLines(j, running),
    elapsedMs: Date.now() - j.createdAt,
    weighted: j.phases.reduce((a, p) => a + (p.weighted ?? 0), 0),
    status: j.status,
    blockedWhy: j.blockedWhy,
    owner: operatorName(),
  };
}

// ------------------------------------------------------------------ the ticket

/**
 * The comments a phase is allowed to read, oldest first.
 *
 * Every human comment and unbounded: requirements are amended and documents
 * attached anywhere in a thread, and a window drops them silently. GitLab's
 * system notes (label swaps, assignments, "mentioned in") are not comments and
 * would only crowd the prompt. This system's own notes are dropped too — by
 * marker, and by the older 'Oneshot ' prefix — because feeding its plan and
 * test cases back in as ticket requirements is how a phase ends up working on
 * a summary of itself.
 *
 * `before` (epoch ms) additionally keeps only what was posted earlier than
 * that instant. Nothing in a live run passes it: a run reads its ticket whole.
 * It exists for scripts that re-run a finished phase, which have to see the
 * ticket as it stood when that phase first ran — everything posted afterwards
 * being the output under examination, or a reviewer's answer to it.
 */
export function ticketComments(notes: IssueNote[], before?: number): string[] {
  return notes
    .filter((n) => !n.system && n.body && !isMachineNote(n.body) && !n.body.startsWith('Oneshot '))
    // An undated note cannot be shown to predate the cutoff, and the one it
    // might be is the artifact being re-derived. Unprovable order is excluded
    // rather than assumed.
    .filter((n) => before === undefined || (!!n.created_at && Date.parse(n.created_at) < before))
    .map((n) => n.body);
}

export async function fetchTicket(
  iid: number, opts: { notesBefore?: number } = {},
): Promise<Ticket | null> {
  const res = await getIssue(iid);
  if (!res.ok || !res.data) return null;
  const notes = await allIssueNotes(iid);
  if (!notes.ok) log.warn(`#${iid}: could not read the ticket's comments; phases see the description only`, { error: notes.error });
  const comments = notes.ok && notes.data ? ticketComments(notes.data, opts.notesBefore) : [];
  const docs = await collectTicketDocs(iid, [
    { where: 'description', body: res.data.description ?? '' },
    ...comments.map((body, i) => ({ where: `comment ${i + 1}`, body })),
  ]).catch((err: Error) => {
    log.warn(`#${iid}: could not collect the ticket's documents`, { error: err.message });
    return { documents: [], externalDocs: [] };
  });
  return {
    iid: res.data.iid,
    title: res.data.title,
    description: res.data.description,
    labels: res.data.labels,
    notes: comments,
    documents: docs.documents,
    externalDocs: docs.externalDocs,
  };
}

// -------------------------------------------------------------------- resuming

export type ResumeDecision =
  | { kind: 'fresh'; archive: string | null }
  | { kind: 'resume'; journal: RunJournal }
  | { kind: 'refuse'; reason: string };

/**
 * What an existing journal means for this claim.
 *
 * 'running' and 'aborted' are the same situation seen from two sides — a run
 * that stopped without finishing. Both resume, keeping the run id and the whole
 * phase history, because that history is what makes a resume cost nothing for
 * the phases that already succeeded.
 *
 * 'done' is a delivered run: the ticket has come back, so it gets a new run and
 * the old directory moves aside rather than being written over.
 */
function decideResume(existing: RunJournal | null): ResumeDecision {
  if (!existing) return { kind: 'fresh', archive: null };

  // 'parked' is the Review label's opt-in wait (plan approval, merge
  // test-case approval, merge) — an ordinary, human-caused resumption exactly
  // like 'running'/'aborted', not a block: no cooldown, no label swap, and
  // the next scan's claim is what re-checks it. See src/conductor/reviewgate.ts.
  if (existing.status === 'running' || existing.status === 'aborted' || existing.status === 'parked') {
    return { kind: 'resume', journal: existing };
  }

  if (existing.status === 'blocked') {
    const since = Date.now() - (existing.blockedAt ?? 0);
    if (since < BLOCK_COOLDOWN_MS) {
      return { kind: 'refuse', reason: 'blocked cooldown — remove the block or wait' };
    }
    // Past the cooldown the human has evidently re-labelled it deliberately.
    return { kind: 'resume', journal: existing };
  }

  return { kind: 'fresh', archive: existing.runId };
}

/**
 * decideResume() for a journal journalOwner() has judged. One that is another
 * project's by its own record is never resumed, whatever its status: it is
 * archived after the claim and the ticket starts fresh. One that is ours is
 * decided on its status alone — including when its worktree has to be dropped,
 * which is a question for the resume (worktreeToResume()), never a reason to
 * throw away its phases and open a second MR.
 */
export function decideClaim(existing: RunJournal | null, owner: JournalOwner | null): ResumeDecision {
  if (existing && owner?.kind === 'foreign') return { kind: 'fresh', archive: existing.runId };
  return decideResume(existing);
}

// -------------------------------------------------------------- control flow

type Control =
  | { kind: 'advance' }
  | { kind: 'retry'; at: number }
  | { kind: 'cycle'; jumpTo: number; windowEnd: number }
  | {
    kind: 'stop'; status: 'blocked' | 'aborted' | 'parked'; reason: string;
    /**
     * No remediate session can clear this block: it needs a person (a verdict,
     * a config fix, an account notice) or it lifts on its own (a usage limit).
     * Do not spend a remediation establishing that.
     */
    noRemediation?: boolean;
  };

/**
 * `labels` plus the in-review label, when one is configured — the set a run
 * takes off the ticket when it stops waiting on a reviewer.
 */
function withInReview(cfg: ReturnType<typeof projectConfig>, labels: string[]): string[] {
  return cfg.labels.inReview ? [...labels, cfg.labels.inReview] : labels;
}

/**
 * The one label edit a finished — merged — run makes. Off: the entry label,
 * the blocked label (a run that was blocked and later resumed still carries
 * it) and the in-review marker. On: the exit label and, while the team has the
 * local automation tests on, their trigger (mergeTriggerLabel). That second
 * label is what starts the post-merge phases — local-tests-scope, QA's
 * approval, local-tests-run and its results — so a merged ticket goes on to its
 * Cypress run without anybody adding a label by hand. One swap, so the board
 * never shows the ticket merged without the request that follows from it.
 */
export function doneLabelSwap(
  cfg: ReturnType<typeof projectConfig>, atMerge: string | null = mergeTriggerLabel(cfg),
): { remove: string[]; add: string[] } {
  return {
    remove: withInReview(cfg, [cfg.labels.entry, cfg.labels.blocked]),
    add: atMerge ? [cfg.labels.exit, atMerge] : [cfg.labels.exit],
  };
}

/**
 * The label edit of a run handed off at merge (ONESHOT_HANDOFF_AT_MERGE). Off:
 * the entry label and the pickup label, so no conductor — this one or a
 * teammate's desk — takes the ticket up again, and the blocked label. On: the
 * in-review marker, since the MR now waits on a person. Never the exit label or
 * the automation trigger: whether it merged is the team's to mark on GitLab.
 */
export function handoffLabelSwap(
  cfg: ReturnType<typeof projectConfig>, pickup: string | null = pickupLabel(),
): { remove: string[]; add: string[] } {
  return {
    remove: [cfg.labels.entry, cfg.labels.blocked, ...(pickup ? [pickup] : [])].filter(Boolean),
    add: cfg.labels.inReview ? [cfg.labels.inReview] : [],
  };
}

/** The ticket note a handed-off run leaves, naming the MR it hands over. */
export function handoffNote(runId: string, mrUrl: string | undefined): string {
  return `Oneshot is done with this ticket: the merge request ${mrUrl ?? '(none recorded)'} is ready `
    + 'for review. Merging it is the team\'s call on GitLab; Oneshot will not watch it, mark it '
    + `merged or start the automation tests.\n\nRun \`${runId}\` — complete.`;
}

export function statusForFailure(p: PhaseConfig, infra = false): PhaseRecord['status'] {
  if (p.onFail === 'skip') return 'skipped';
  if (p.onFail === 'warn') return 'warned';
  // Recorded before the onFail policy is consulted, because the policy is about
  // what a WRONG RESULT means and an infra death produced no result at all.
  if (infra) return 'infra';
  return 'failed';
}

/**
 * The status a code phase's result is recorded under.
 *
 * A park is decided BEFORE the failure policy, because it is not a failure:
 * `merge` returns `ok: false, park: true` on every poll of a Review ticket's MR
 * that no person has merged yet. Recording those as 'failed' filled the ledger
 * with a failed merge per poll (32 of 37 merge rows), burying the handful of
 * real refusals and disagreeing with the `In Review` label on the ticket.
 */
export function codePhaseStatus(
  p: PhaseConfig, done: { ok: boolean; park?: boolean },
): PhaseRecord['status'] {
  if (done.ok) return 'ok';
  if (done.park) return 'parked';
  return statusForFailure(p);
}

/**
 * How long a resumed, merge-parked run should keep waiting before the merge
 * phase asks GitLab again — or null when it should run now.
 *
 * `wasParked` must be the run's status as it was CLAIMED, before the resume
 * flips the journal to 'running'. Checking the live journal instead is what
 * made this gate dead code: it always read 'running', so every conductor tick
 * walked the pipeline to `merge` and wrote another row, every ~3 minutes under
 * --follow and every minute under the loop, instead of once per poll window.
 */
export function mergePollWait(o: {
  wasParked: boolean; reviewMode: boolean; dryRun: boolean;
  lastCheckAt: number | undefined; mergeSucceeded: boolean; now: number;
}): number | null {
  if (!o.wasParked || !o.reviewMode || o.dryRun || o.mergeSucceeded) return null;
  if (typeof o.lastCheckAt !== 'number') return null;
  const dueIn = o.lastCheckAt + MERGE_POLL_MS - o.now;
  return dueIn > 0 ? dueIn : null;
}

/**
 * Whether a run that is parking now is only being put back where it was found.
 *
 * True when it was claimed parked, stops parked for the same reason, and no
 * phase ran in between. Any of the three failing means something happened this
 * pass — a gate was answered, a phase ran, the wait changed — and the park is
 * recorded in full.
 */
export function isRepark(o: {
  wasParked: boolean; parkedWhy: string | undefined; reason: string | undefined;
  phasesAtClaim: number; phasesNow: number;
}): boolean {
  return o.wasParked && o.reason !== undefined && o.reason === o.parkedWhy
    && o.phasesNow === o.phasesAtClaim;
}

/**
 * Whether the machine is frozen against a remediate session — null when it is
 * not — and if so, what the blocked note says about it ('' when the freeze
 * explains itself). Checked before any guard about the run's own history,
 * because none of these is a judgement about the block.
 *
 * A dry run changes nothing anywhere, and a human pause is a freeze; neither is
 * the moment to start editing the machine's configuration.
 *
 * A quota park is the account's own freeze. The remediate session would hit
 * the same subscription limit on its first turn, park again and record
 * `fixed: false` — spending one of MAX_REMEDIATIONS, and, because the
 * exact-block guard ignores `fixed`, later refusing a real remediation of the
 * same block as one that "already fixed something". The usage-limit stop is
 * marked `noRemediation`, but other stops reach remediation while the park is
 * in force: a group member's ordinary failure out-claims its sibling's
 * rate-limited stop in claim(); a code phase runs without passing checkQuota()
 * and can block during another run's park; and merge's feedbackRound() turns
 * its own quota refusal into an ordinary blocked stop. attemptRemediation()
 * calls runPhase() directly, past that gate, so the park is read here — the one
 * place every one of those paths goes through.
 */
export function remediationFreeze(o: {
  dryRun: boolean; paused: boolean; quotaParked: boolean;
}): string | null {
  if (o.dryRun || o.paused) return '';
  if (o.quotaParked) {
    return 'Self-remediation was not attempted: the account is parked after a subscription ' +
      'usage limit, and a remediate session would hit the same limit on its first turn.';
  }
  return null;
}

/** A finding as review-partial.json carries it — only `severity` is read here. */
export interface PartialFinding { severity?: string; [k: string]: unknown }

/**
 * What a dead review session's partial file is worth, if anything.
 *
 * Only a blocker or a major is salvaged into a verdict, and the asymmetry is
 * the whole point: 'approve' asserts that the entire diff was read, which a
 * session that died cannot assert about the dimensions that never reported,
 * while a recorded blocker is a fact about the code that an unfinished review
 * does not make less true. A partial holding only minors is left alone — the
 * infra re-attempt it would otherwise pre-empt is the better answer there.
 *
 * The salvaged 'changes-requested' is treated like a complete review's: the
 * salvage marks the session ok, then `failedCases()` (via
 * reviewRequestsChanges) fails the phase, so review's own `cycle → implement`
 * sends these findings to implement, instead of burning its infra attempts at
 * review with nothing on record. If review's laps run out, `qualityGate()`
 * still refuses the merge on the recorded verdict.
 *
 * Every finding is carried into the artifact, not just the serious ones: the
 * verdict is decided by the serious ones, but a minor the session had already
 * written down is still review output and implement reads the whole list.
 *
 * The file is freehand model output and `readArtifact`'s type is erasure, not
 * validation, so `findings` is checked to be an array before it is touched: a
 * partial that parses but holds an object or a string salvages nothing and
 * falls back to the infra re-attempt, rather than throwing out of runTicket.
 */
export function salvagedReview(
  findings: unknown, error: string | null,
): { summary: string; blocked: null; verdict: string; findings: PartialFinding[] } | null {
  if (!Array.isArray(findings) || findings.length === 0) return null;
  const list = findings.filter((f): f is PartialFinding => typeof f === 'object' && f !== null);
  const serious = list.filter((f) => f.severity === 'blocker' || f.severity === 'major');
  if (!serious.length) return null;
  const ids = serious.map((f) => `${String(f.id ?? '?')} [${String(f.severity)}]`).join(', ');
  return {
    summary: `Salvaged from review-partial.json: ${list.length} finding(s) recorded before `
      + `the session died (${error ?? 'no error text'}), including ${serious.length} `
      + `blocker/major: ${ids}. The review is PARTIAL — a dimension that never reported is `
      + 'unreviewed, not clean.',
    blocked: null,
    verdict: 'changes-requested',
    findings: list,
  };
}

/**
 * A review that asked for changes did not pass, so it cycles to implement.
 *
 * Before #8344 a 'changes-requested' review was recorded ok and the run moved
 * on. Its findings reached implement only if verify ALSO failed, and nothing
 * else ever fixed them: on #8344 verify passed, so two major findings rode
 * through ui-evidence and the MR untouched, and the merge refused at the very
 * end. Failing the phase here sends the findings to implement through review's
 * own `cycle` policy, bounded by its maxLaps. When those laps are spent the
 * runner lets the run continue to the MR, and qualityGate still refuses the
 * merge on the same verdict — the same end state as before, reached only after
 * the run has tried to fix it.
 */
export function reviewRequestsChanges(data: Record<string, unknown> | null | undefined): string | null {
  const review = data as { verdict?: string; findings?: Array<{ id?: string; severity?: string }> } | null;
  if (review?.verdict !== 'changes-requested') return null;
  const serious = (review.findings ?? []).filter((f) => f.severity === 'blocker' || f.severity === 'major');
  const ids = serious.map((f) => `${f.id ?? '?'} [${f.severity}]`).join(', ') || 'none listed';
  return `review requested changes with ${serious.length} blocker/major finding(s): ${ids}`;
}

/**
 * A phase that executed its case list and recorded failures did NOT succeed.
 *
 * `verify` returns ok for *running* the list, whatever the verdicts —
 * the schema's `ok` means "the session finished and produced its artifact", not
 * "the work is right". Until now the only thing that read the verdicts back was
 * `qualityGate()` inside the merge phase, which is three phases too late: a run
 * whose own cases fail still spends `ui-evidence`, still opens an MR, and only
 * then refuses to merge. The reviewer gets an MR nobody can merge, and the lap
 * that would have fixed the code is spent proving it is broken.
 *
 * The phase is already configured `onFail: cycle → implement`. This makes
 * that policy fire on the thing it was written for, so the failure returns to
 * `implement` while it is still cheap — before an MR exists. `qualityGate()`
 * stays where it is as a backstop: it re-derives the same fact deterministically
 * at the merge, and a check that only runs early is a check a resumed run skips.
 */
export function failedCases(name: string, data: Record<string, unknown> | null | undefined): string | null {
  if (name === 'review') return reviewRequestsChanges(data);
  if (name !== 'verify') return null;
  const results = (data as { results?: Array<{ id?: string; result?: string }> } | null)?.results;
  if (!Array.isArray(results) || results.length === 0) return null;
  const failed = results.filter(countsAsFailure);
  if (failed.length === 0) return null;
  const ids = failed.map((r) => r.id ?? '?').join(', ');
  const other = results.filter((r) => r.result === 'blocked' || r.result === 'skipped').length;
  const tail = other ? ` (${other} further case(s) blocked or never run)` : '';
  return `${name} recorded ${failed.length} failing case(s) of ${results.length}: ${ids}${tail}`;
}

/**
 * Keep a 'pre-existing' label only where the base branch confirmed it.
 *
 * The label lets a failing case past both the verify cycle and the merge gate,
 * and until now it rested on verify's word alone. `base-check` re-ran those
 * cases on the base branch; a case keeps the label only if it failed there
 * too AND the check judged it outside this ticket's scope. Everything else —
 * it passed on the base, the check could not run it, no check ran at all
 * (`check` null), or it covers what the ticket asked for — goes back to
 * 'fail', which is exactly what it was before the label existed. Unproven is
 * not proven.
 *
 * "Fails on the base" alone proves only half the claim. A case covering the
 * ticket's own criteria, or the bug it reports, fails on the base by
 * definition, so the base check confirmed exactly the mislabel it exists to
 * catch: an implement lap that fixed the wrong path left the reported bug
 * standing, verify cited a base line the diff really does not touch, the base
 * failed the same way, and the merge gate opened on a non-fix. Scope is
 * therefore judged twice, neither time by verify: deterministically, from the
 * cases testcases tagged `happy` (`ownScope`, see ticketScopeIds), and by the
 * check session from the ticket and its criteria (`inTicketScope`, which
 * fails closed when missing).
 *
 * `unavailable` is why no trustworthy check could run, when the caller knows
 * it; every label is then refused with that reason instead of a bare "no check
 * ran".
 *
 * The evidence is rewritten either way, so the MR note and implement's fix
 * list say what the base showed rather than what verify guessed.
 */
export function applyBaseCheck(
  results: CaseResult[], check: BaseCheck | null, base: string,
  opts: { ownScope?: ReadonlySet<string>; unavailable?: string } = {},
): { results: CaseResult[]; confirmed: string[]; rejected: string[] } {
  const confirmed: string[] = [];
  const rejected: string[] = [];
  const at = check?.baseCommit ? ` @ ${check.baseCommit.slice(0, 8)}` : '';
  const out = results.map((r) => {
    if (r.result !== 'pre-existing') return r;
    const seen = (check?.results ?? []).find((c) => c.id === r.id);
    const why = labelRefusal(r, seen, base, at, opts);
    if (why === null) {
      confirmed.push(r.id);
      return { ...r, evidence: `confirmed on ${base}${at}: ${seen?.evidence ?? ''} — verify: ${r.evidence}` };
    }
    rejected.push(r.id);
    return { ...r, result: 'fail' as const, evidence: `claimed pre-existing, NOT confirmed — ${why} — verify: ${r.evidence}` };
  });
  return { results: out, confirmed, rejected };
}

/**
 * What one base-check session's outcome means for the labels it was proving.
 *
 * A death is the machinery, not a verdict. It used to fold into "not
 * confirmed", which scored verify 'failed' — verify's own session had
 * succeeded, so its infra flag was clear — spent a verify lap, and sent
 * implement to fix a case nobody had checked on the base. Two such deaths are
 * exactly the laps-burned-then-blocked shape this phase exists to prevent. So:
 *
 * - `stopping` (aborted, state/PAUSE, or a usage-limit park) makes it 'died'
 *   whatever the session returned, ahead of every other branch. A pause does
 *   not kill a session: pause-check.cjs denies its side-effectful tools and
 *   tells it to stop and write a summary, so a paused check comes back
 *   blocked or all-'inconclusive'. Read as 'unavailable' or 'answered', that
 *   refused every label, failedCases() fired, and verify was recorded
 *   'failed' before afterFailure() ever looked at PAUSE — a lap spent on a
 *   check the brake had stopped.
 * - A usage limit or an account gate is 'died' at once: every re-attempt
 *   would hit it again.
 * - Only a plain infra death (a timeout, a stall, a killed spawn) is
 *   re-attempted in place (`retry`), up to MAX_BASE_CHECK_ATTEMPTS. Past that it
 *   is 'exhausted', which stops the run rather than handing verify an infra
 *   death: afterFailure() would re-run verify, and each verify re-run calls
 *   base-check afresh with its own attempts, so the two caps multiplied —
 *   nine base-check sessions and two extra verify sessions before the run
 *   blocked.
 *
 * 'unavailable' is a session that finished without an answer it would stand
 * behind (blocked, or no artifact): a fail-closed "not confirmed", as before.
 */
export function baseCheckOutcome(
  out: Pick<PhaseOutput, 'ok' | 'data' | 'blocked' | 'error' | 'infra' | 'rateLimited' | 'accountAction'>,
  attempt: number, stopping: boolean,
):
  | { kind: 'answered'; data: BaseCheck }
  | { kind: 'retry' }
  | { kind: 'unavailable'; why: string }
  | { kind: 'died'; why: string }
  | { kind: 'exhausted'; why: string } {
  if (stopping) {
    const said = out.accountAction ?? out.error ?? out.blocked;
    return { kind: 'died', why: `the run was stopped or paused during base-check${said ? ` (${said})` : ''}` };
  }
  if (out.ok && out.data) return { kind: 'answered', data: out.data as BaseCheck };
  const dead = Boolean(out.infra || out.rateLimited || out.accountAction);
  if (!dead) {
    return { kind: 'unavailable', why: `the base-check session gave no answer: ${out.blocked ?? out.error ?? 'no result'}` };
  }
  if (out.rateLimited || out.accountAction) {
    return { kind: 'died', why: `the base-check session died: ${out.accountAction ?? out.error ?? 'no error text'}` };
  }
  if (attempt < MAX_BASE_CHECK_ATTEMPTS) return { kind: 'retry' };
  return {
    kind: 'exhausted',
    why: `the base-check session died of infrastructure ${attempt + 1} times in a row: ${out.error ?? 'no error text'}`,
  };
}

/**
 * Hand a base-check death to verify, and say whether it stops the run.
 *
 * verify's output is marked infra either way, so its record is 'infra' and
 * costs no lap. For 'died' the existing paths then decide: an account gate
 * stops the run, a usage limit parks it, and an abort or a pause ends it and
 * the resume re-runs verify. For 'exhausted' the returned hard stop blocks the
 * run instead of afterFailure()'s re-attempt, because a verify re-run starts
 * base-check's in-place attempts over (see baseCheckOutcome).
 */
export function verifyAfterBaseCheckDeath(
  verify: PhaseOutput,
  death: { kind: 'died' | 'exhausted'; why: string; out: Pick<PhaseOutput, 'rateLimited' | 'accountAction'> },
): string | undefined {
  verify.ok = false;
  verify.infra = true;
  verify.rateLimited ||= death.out.rateLimited;
  verify.accountAction ??= death.out.accountAction;
  verify.error = death.why;
  if (death.kind !== 'exhausted') return undefined;
  return `${death.why}. Re-running verify would start base-check's re-attempts over, so the run ` +
    "stops here instead: check base-check's maxTurns and timeoutMin in config/phases.json (still " +
    'an estimate) and whether the base app comes up, then unblock it. No verify lap was spent.';
}

/** Every migration file, at any depth of the work repo. */
const MIGRATION_PATHSPEC = '*/migrations/*.py';

/**
 * Why a base-branch check cannot be independent of this change, or null when
 * it can.
 *
 * Every app instance runs on the one local Postgres (app.cjs copies
 * hrdb/local_settings.py unchanged into each checkout), verify has already
 * applied this branch's migrations to it and written its data there, and
 * nothing ever unapplies them: app.cjs only migrates forward, and Django does
 * not reverse a migration the base's graph has never heard of. So the base app
 * runs base code on THIS branch's schema and rows. A buggy data migration, or a
 * NOT NULL column one create path forgot, then fails the same way on both
 * sides, the check scores 'fails', and a regression the change introduced is
 * confirmed as "not caused by this change". `migrations` null means git could
 * not say, which is not the same as "none".
 */
export function sharedDatabaseRefusal(migrations: string[] | null, base: string): string | null {
  if (migrations === null) {
    return `could not list this branch's migrations, so a failure on ${base} cannot be shown to be ` +
      'independent of the change';
  }
  if (!migrations.length) return null;
  const named = migrations.slice(0, 3).join(', ')
    + (migrations.length > 3 ? ` and ${migrations.length - 3} more` : '');
  return `this branch migrates the shared database (${named}), so a failure on ${base} is not ` +
    'independent of the change';
}

/** Why a 'pre-existing' label is refused, or null when the base check proved it. */
function labelRefusal(
  r: CaseResult, seen: NonNullable<BaseCheck['results']>[number] | undefined, base: string, at: string,
  opts: { ownScope?: ReadonlySet<string>; unavailable?: string },
): string | null {
  const ownScope = `failing on ${base} is what the change was meant to fix`;
  if (opts.ownScope?.has(r.id)) {
    return `tagged 'happy', so it exercises this ticket's own acceptance criteria — ${ownScope}`;
  }
  if (opts.unavailable) return opts.unavailable;
  if (!seen) return 'no base-branch check ran for it';
  const observed = `: ${seen.evidence ?? ''}`;
  if (seen.onBase === 'passes') return `passes on ${base}${at}${observed}`;
  if (seen.onBase !== 'fails') return `could not be checked on ${base}${observed}`;
  if (!String(r.evidence ?? '').trim()) {
    return `fails on ${base}${at}, but verify recorded no evidence for the label${observed}`;
  }
  if (seen.inTicketScope === true) return `covers this ticket's own scope — ${ownScope}${observed}`;
  if (seen.inTicketScope !== false) {
    return `fails on ${base}${at}, but the check did not judge whether it is this ticket's scope${observed}`;
  }
  return null;
}

/**
 * Refuse a UI-evidence pack that reports success and proves nothing.
 *
 * `UI_EVIDENCE_SCHEMA` requires `screenshots` and `observations` to be PRESENT,
 * and an empty array satisfies that. So a session can return both empty, record
 * ok, and publish nothing at all: `publish.ts` returns null for a pack with no
 * attachments, no observations and no conformance rows, which is silent by
 * design — there is genuinely nothing to say. The hole is that nothing says it
 * to anyone. The reviewer gets an MR with no evidence comment and the journal
 * says the phase passed.
 *
 * Two shapes are refused, and only these two:
 *
 *   - nothing at all. Either kind of evidence on its own is complete: the
 *     prompt promises a non-visual change that zero screenshots and a full
 *     table is a whole pack, and that promise has to hold here too.
 *   - an observation table in which no value moved. A row proving something
 *     did NOT regress is legitimate, so one unchanged row among changed ones
 *     is a control, not a defect. A table where NOTHING moved is the defect:
 *     it is published as the evidence for a change it does not show.
 *
 * What this does NOT ask is whether the evidence is honest. A value painted
 * onto the page before the capture, or a base read from a checkout the session
 * altered to produce it, both yield packs that pass here — those are guarded at
 * the Bash surface in `git-guard.cjs` and in the phase prompt. This answers the
 * cheaper question underneath: is there any evidence at all.
 *
 * ui-evidence is `onFail: warn`, so a refusal flags the pack and lets the run
 * carry on to the MR. Evidence quality should not hold a correct fix.
 */
export function uiEvidenceRefusal(
  data: Record<string, unknown> | null | undefined,
): string | null {
  if (!data) return null;
  const arr = (k: string): unknown[] => (Array.isArray(data[k]) ? data[k] as unknown[] : []);
  const shots = arr('screenshots');
  const observations = arr('observations') as Array<{ before?: string; after?: string }>;
  const conformance = arr('designConformance');

  if (shots.length === 0 && observations.length === 0 && conformance.length === 0) {
    return 'ui-evidence produced no screenshots, no observations and no design comparison.'
      + ' The phase reported success and there is nothing for a reviewer to look at,'
      + ' so the MR carries no evidence comment at all.';
  }

  const moved = observations
    .filter((o) => String(o.before ?? '').trim() !== String(o.after ?? '').trim());
  if (observations.length > 0 && moved.length === 0) {
    return `ui-evidence published ${observations.length} measured value(s) and every one is`
      + ' unchanged between the base and this branch. A table in which nothing moved is not'
      + ' evidence of a change.';
  }
  return null;
}

/**
 * The one-screen account of a run that did not finish.
 *
 * A stopped run previously said only what went wrong, on a single line that
 * long reasons truncate. What a person actually asks next is "which phase",
 * "how did it get there" and "what do I do" — so the phase history, the
 * attempts already spent and the recovery command are printed together, with
 * infra deaths marked as such so nobody spends time investigating a phase that
 * was merely cancelled.
 */
function logStopDetail(journal: RunJournal, headline: string): void {
  const laps = journal.phases.filter((p) => p.status === 'failed').length;
  const infra = journal.phases.filter((p) => p.status === 'infra').length;
  const trail = journal.phases.slice(-6)
    .map((p) => `${p.phase}:${p.status}${p.status === 'infra' ? '(no lap)' : ''}`)
    .join(' → ');

  log.info(`   ${headline} at '${journal.stoppedPhase ?? 'no phase'}'`, {
    run: journal.runId,
    failedLaps: laps,
    infraDeaths: infra,
  });
  if (trail) log.info(`   trail  ${trail}`);
  if (journal.blockedWhy) log.info(`   why    ${journal.blockedWhy.split('\n')[0]}`);
  if (journal.status === 'blocked') {
    log.info(`   next   npm run unblock -- ${journal.iid}   (drops the failed records, re-labels)`);
  }
}

/**
 * Move the index, or end the run.
 *
 * A cycle forces every phase from the target up to the one that failed, which
 * is the whole point: a qa cycle sits AFTER mr, merge and deploy, so unless
 * those re-run the fix never reaches the box that rejected it. `testcases` is
 * the single exception — that list is written once and pinned, because verify
 * and qa comparing runs against two different lists compares nothing.
 *
 * `list` and `forced` are passed in rather than closed over so the index
 * arithmetic can be single-stepped in a test without standing up a run — it
 * decides which phases re-run, which is the one thing here worth proving.
 */
/**
 * What a test-case gate round means, once its verdict is known.
 *
 * The same reviewer text means two different things depending on how the round
 * ended, which is why this cannot be decided when the text arrives. A comment
 * followed by `approved` is an ADDITION to a list the reviewer accepted — one
 * more case, appended, no session spent. The same comment with no sign-off is a
 * REVISION request, and append is the one verb that cannot express "TC-05 is
 * replaced by the three below": it leaves TC-05 in place and files the sentence
 * itself as a case. That is how one list reached 44 cases from 20.
 *
 * `revise` therefore cycles the `testcases` phase, the way the plan gate has
 * always cycled `plan` — a model re-reads the list with the reviewer's words in
 * its prompt, and the editing rules in erp-ticket-test-plan finally have a
 * reader.
 */
export type TestcaseGateRoute = 'blocked' | 'revise' | 'proceed' | 'park';

export function testcaseGateRoute(
  verdict: 'approved' | 'feedback' | 'pending' | 'unavailable',
  canCycle: boolean,
): TestcaseGateRoute {
  if (verdict === 'unavailable') return 'blocked';
  if (verdict === 'approved') return 'proceed';
  // A board with no `testcases` phase configured cannot cycle one. Parking is
  // the honest answer: the reviewer's revision is recorded and a person can
  // act on it, which beats silently treating a revision as an approval.
  if (verdict === 'feedback' && canCycle) return 'revise';
  return 'park';
}

/**
 * The failure window `failedLapsOf` is measured from — 0 normally, or the start
 * of an active MR-feedback fix round, so a case that failed before the reviewer
 * asked for a change does not count against the fix lap's budget.
 *
 * A `confirmed` verdict rebases VERIFY's window the same way a fix round rebases
 * every phase's, and for the same reason: the laps already spent were spent
 * before anyone had said the failure was real, so charging them against the fix
 * QA has just asked for is charging the wrong work.
 *
 * It must be the window BOTH readers use — the gate-entry test and
 * `afterFailure`. While only the gate knew about it, a confirmed run walked past
 * the gate (1 lap since the confirmation, needs 2) into `afterFailure`, which
 * counted from zero, saw 3 laps against a budget of 2 and hard-blocked: one
 * implement attempt after a confirmation, and the cap could never be reached.
 */
export function lapWindow(j: RunJournal, phase: string): number {
  const round = activeRound(j.mrFeedback);
  const feedback = round?.status === 'fixing' ? round.startedAt : 0;
  return phase === 'verify' ? Math.max(feedback, j.verifyConfirmedAt ?? 0) : feedback;
}

/**
 * Where the verify-case gate sends the run, given what QA's replies produced.
 *
 * A reply can both confirm a real bug and supply corrected steps for a
 * different case. `confirmed` wins the routing because it is the one that needs
 * code to change; the corrected steps are written onto the case either way and
 * the full verify after the fix exercises them. Returning on whichever branch
 * came first in the function is what used to bank a confirmation round and then
 * discard it, leaving the case pending forever with one of its two rounds gone.
 */
export function verifyGateRoute(gate: {
  confirmed: unknown[]; rescope: unknown[];
}): 'refix' | 'reverify' | 'settle' {
  if (gate.confirmed.length) return 'refix';
  if (gate.rescope.length) return 'reverify';
  return 'settle';
}

/** Whether a scoped re-run is safe: only when no confirmation is about to change the code. */
export function verifyRescopeIsScoped(gate: { confirmed: unknown[]; rescope: unknown[] }): boolean {
  return gate.rescope.length > 0 && gate.confirmed.length === 0;
}

/**
 * Carry QA's settled verdicts on verify cases into a later lap's results.
 *
 * The verify-case gate lets a person rule on a case that keeps failing: skip
 * it, call it invalid, accept the behaviour as expected, or split it off as
 * pre-existing. Those rulings were written into verify.json once and nowhere a
 * later lap would read them, so any re-run of verify — after the review's fixer
 * commits, after a person's MR comments, after an unblock — executed the case
 * again, failed it again, and walked the run back to the same gate to ask the
 * same person the same question. A ruling a person made about a case holds for
 * the rest of the run.
 *
 * Applied only where the fresh result is a failure: a case QA skipped that now
 * passes simply passes. `confirmed` and `missing-steps` are not rulings that
 * settle a case — they ask for more work — so they are not carried.
 */
export function applyStandingDecisions(
  results: CaseResult[],
  decisions: ReadonlyArray<{ caseId: string; verdict: string; by: string }> | undefined,
): { results: CaseResult[]; applied: string[] } {
  const standing = new Map<string, { verdict: string; by: string }>();
  for (const d of decisions ?? []) {
    if (['skip', 'invalid', 'expected', 'pre-existing'].includes(d.verdict)) standing.set(d.caseId, d);
    else standing.delete(d.caseId); // a later `confirmed` reopens what an earlier ruling settled
  }
  const applied: string[] = [];
  const out = results.map((c) => {
    const d = standing.get(c.id);
    if (!d || !countsAsFailure(c)) return c;
    applied.push(c.id);
    return d.verdict === 'expected'
      ? { ...c, result: 'pass' as const, evidence: `QA (${d.by}) ruled this expected behaviour earlier in this run. ${c.evidence ?? ''}`.trim() }
      : { ...c, result: 'skipped' as const, evidence: `QA (${d.by}) marked this ${d.verdict} earlier in this run. ${c.evidence ?? ''}`.trim() };
  });
  return { results: out, applied };
}

/**
 * What a `verify` verdict that is ALREADY on record means for the lap about to
 * start: nothing ('run'), ask the QA gate about it ('gate'), or go and make the
 * fix it asked for ('cycle').
 *
 * `verify` answers through its artifact — which cases failed — and the loop
 * acts on that answer in the same pass: cycle to `implement`, or, once its laps
 * are spent, ask QA what each still-failing case means. Both decisions lived
 * only in that pass. A run that stopped right after them (a conductor restart,
 * or the park the gate itself asks for) came back holding a failed record and
 * nothing that remembered why, so the loop did the one thing it knew: run the
 * whole case list again.
 *
 * On #9174 that was four of six verify laps. The conductor was restarted one
 * second after lap 0 recorded its single failing case, and lap 1 re-ran all
 * twenty cases instead of cycling to the fix. Then the run parked at the QA
 * gate over that same case — and laps 3, 4 and 5 re-ran the list once per
 * conductor tick, 3.8M weighted tokens and fifty-seven minutes, while the
 * question sat unanswered on the ticket. The gate was written to be polled once
 * a tick (checkVerifyGate); the loop could only reach it through a session.
 *
 * 'run' whenever the record is not that verdict: the last lap is not a failure,
 * the artifact on disk is older than it (a lap that died left the previous
 * lap's file), it names no failing case, or QA's corrected steps are waiting
 * for their scoped re-run. Pure, so each of those is pinned by a test.
 */
export type RecordedVerify = 'run' | 'gate' | 'cycle';

export function recordedVerifyVerdict(o: {
  phases: Array<Pick<PhaseRecord, 'phase' | 'status' | 'startedAt' | 'endedAt'>>;
  /** verify.json as it stands on disk, and when it was last written. */
  artifact: Record<string, unknown> | null;
  artifactMtimeMs: number | null;
  maxLaps: number;
  /** lapWindow(): only failures from here on spend the lap budget. */
  window: number;
  cycleTo: string | undefined;
  /** QA's corrected steps are waiting for a scoped re-run (journal.verifyRescopeCases). */
  rescopePending: boolean;
}): RecordedVerify {
  const mine = o.phases.filter((p) => p.phase === 'verify');
  const last = mine[mine.length - 1];
  if (!last || last.status !== 'failed' || o.rescopePending) return 'run';
  if (failedCases('verify', o.artifact) === null) return 'run';
  if (o.artifactMtimeMs === null || o.artifactMtimeMs < last.startedAt) return 'run';

  const spent = mine.filter((p) => p.status === 'failed' && p.startedAt >= o.window).length;
  if (spent >= o.maxLaps) return 'gate';

  if (!o.cycleTo) return 'run';
  const fixedSince = o.phases.some((p) => p.phase === o.cycleTo
    && (p.status === 'ok' || p.status === 'warned') && p.startedAt >= last.endedAt);
  return fixedSince ? 'run' : 'cycle';
}

/**
 * The already-passed phases a later fixer commit has overtaken.
 *
 * `candidates` are the phases after `review`, in order; one is stale when its
 * last passing record started before `fixedAt`, the moment the review loop last
 * saw its fixer change the branch (ReviewLedger.fixedAt). Asked of the records
 * rather than of HEAD-at-entry, so the answer is the same on the pass that ran
 * the fixer and on a later one that only finished the review.
 */
export function phasesStaleSince(
  candidates: string[],
  phases: Array<Pick<PhaseRecord, 'phase' | 'status' | 'startedAt'>>,
  fixedAt: number | undefined,
): string[] {
  if (!fixedAt) return [];
  return candidates.filter((name) => {
    const passed = phases.filter((r) => r.phase === name && (r.status === 'ok' || r.status === 'warned' || r.status === 'skipped'));
    const last = passed[passed.length - 1];
    return last !== undefined && last.startedAt < fixedAt;
  });
}

/** How a review lap rejected as incomplete is recorded — and recognised again, to tell the retry what was missing. */
export const INCOMPLETE_REVIEW = 'the review reports part of the change as not reviewed';

/**
 * How many times in a row a phase has just failed: its `failed` records since
 * its last passing one. Infra deaths and `parked` marks are neither — the phase
 * never got to answer — so they neither count nor break the streak.
 */
export function failuresInARow(
  phases: Array<Pick<PhaseRecord, 'phase' | 'status'>>, name: string,
): number {
  let n = 0;
  for (let i = phases.length - 1; i >= 0; i -= 1) {
    const r = phases[i]!;
    if (r.phase !== name) continue;
    if (r.status === 'failed') n += 1;
    else if (r.status === 'ok' || r.status === 'warned' || r.status === 'skipped') break;
  }
  return n;
}

export function nextIndex(
  control: Exclude<Control, { kind: 'stop' }>,
  current: number,
  lastMember: number,
  list: PhaseConfig[],
  forced: Set<string>,
): number {
  if (control.kind === 'retry') {
    // A retry means "run it again", and runOne() has already taken the phase
    // out of `forced` at its start. Without putting it back, a phase that
    // succeeded on an EARLIER lap reads as done and shouldSkip() passes the
    // retry by: a re-plan against reviewer feedback died of infra, was
    // skipped, and the old plan was re-published for approval as though it
    // were the revision. The same hole skips an implement retry inside a
    // review cycle, and an infra re-attempt of any phase that had passed.
    //
    // Only the retried phase is re-forced, and that is deliberate even though
    // a phase can belong to a `group` (testcases+review, ui-evidence+mr). The
    // group is rebuilt from scratch on the retry pass, and its rebuild breaks
    // on the first member shouldSkip() answers true for — a still-succeeded
    // sibling is not forced, so it is not re-run and the group collapses to a
    // solo run of the retried member. That is the intended shape: the sibling
    // passed and re-running it buys nothing. Forcing the whole group back in
    // would spend a fresh session on work that is already done.
    forced.add(list[control.at]!.name);
    return control.at;
  }
  if (control.kind === 'cycle') {
    for (let k = control.jumpTo; k <= control.windowEnd; k += 1) {
      const name = list[k]!.name;
      if (name === 'testcases') continue;
      forced.add(name);
    }
    log.warn(`cycling back to ${list[control.jumpTo]!.name}`, {
      from: list[control.windowEnd]!.name,
      forced: [...forced].join(', '),
    });
    return control.jumpTo;
  }
  return Math.max(current, lastMember) + 1;
}

/**
 * Free re-attempts a phase gets for deaths that were never its own verdict.
 *
 * Three, raised from two after #8344: a large ticket's sessions run long
 * enough that a flaky connection kills more of them, and both verify and
 * implement used up their two re-attempts on stalls within an hour, blocking
 * the run overnight on a network that came back. Still bounded, because
 * anything that survives three clean re-attempts is a real problem that should
 * reach a person rather than spin here.
 */
const MAX_INFRA_ATTEMPTS = 3;

/**
 * base-check's own in-place re-attempts, kept at two when the phase cap rose to
 * three: every verify re-run starts base-check's attempts over, so the two caps
 * multiply (see baseCheckOutcome), and #8344 never lost a base-check session.
 */
const MAX_BASE_CHECK_ATTEMPTS = 2;

interface PhaseResult {
  cfg: PhaseConfig;
  index: number;
  lap: number;
  startedAt: number;
  endedAt: number;
  /** phase_runs row, kept so a conductor-side overrule can correct the ledger. */
  rowId: number;
  out: PhaseOutput;
  /**
   * Set by a conductor-side overrule that must STOP the run rather than let
   * the phase's onFail policy retry or cycle it — the evidence says no lap
   * will help and a human (or the operator) has to look.
   */
  hardStop?: string;
}

/**
 * Run one ticket. Resumable: an existing journal means this is a RESUMPTION,
 * and phases that already succeeded are skipped rather than re-paid for.
 */
/** A gate the green zone can lift; RunJournal.liftedGates records which it did. */
type LiftedGate = NonNullable<RunJournal['liftedGates']>[number];

export async function runTicket(
  issue: Issue,
  opts: { conductor: string; signal?: AbortSignal },
): Promise<RunOutcome> {
  const cfg = projectConfig();
  const iid = issue.iid;
  // Label-gated phases are FILTERED OUT, not skipped in place. A phase skipped
  // in place still occupies an index, and `nextIndex`, `cycleTo` and the group
  // batching all do arithmetic on those — so a phase nobody is running must
  // not be in the list they walk. See `labelGated` in src/lib/config.ts.
  const carried = new Set(issue.labels.map((l) => l.toLowerCase()));
  const list = phases().filter((p) => !p.labelGated || carried.has(p.labelGated.toLowerCase()));
  const owner = opts.conductor;

  if (!pickupAnyAssignee() && issue.assignees.length > 0) {
    const me = gitlabUsername();
    if (!me) {
      log.info(`#${iid} — assigned ticket, but this desk has no GitLab identity`);
      return { runId: '', iid, status: 'refused', reason: 'assigned ticket, but this desk has no GitLab identity (npm run token:set)' };
    }
    if (!issue.assignees.some((a) => a.username === me)) {
      const owners = issue.assignees.map((a) => a.username).join(', ');
      log.info(`#${iid} — assigned to ${owners}, not to ${me}`);
      return { runId: '', iid, status: 'refused', reason: `assigned to ${owners}` };
    }
  }

  // A journal from another project (journalproject.ts) is never resumed, whatever
  // its status: it is archived after the claim below and the ticket starts fresh.
  const existing = readJournal(iid);
  const journalHome = existing ? journalOwner(existing) : null;
  if (existing && journalHome?.kind === 'foreign') {
    log.warn(`#${iid} — the run journal on disk is not this project's (${journalHome.why}); starting fresh`);
  }
  const decision = decideClaim(existing, journalHome);
  if (decision.kind === 'refuse') {
    log.warn(`#${iid} — ${decision.reason}`);
    return { runId: '', iid, status: 'refused', reason: decision.reason };
  }

  const resuming = decision.kind === 'resume';
  // Read before the resume below overwrites both: `j` IS decision.journal.
  const wasParked = decision.kind === 'resume' && decision.journal.status === 'parked';
  const parkedWhy = wasParked ? decision.journal.blockedWhy : undefined;
  /** Phase records on the journal as it was claimed — what tells a re-park from a pass that did something. */
  const phasesAtClaim = decision.kind === 'resume' ? decision.journal.phases.length : 0;
  const runId = resuming ? decision.journal.runId : newRunId();

  // The claim is an OWNERSHIP test on both paths, and that is the whole point.
  // Asking "is this ticket claimed?" and then exempting a resume from the
  // question was a hole with a conductor-shaped gap in it: a LIVE run's journal
  // says 'running', decideResume() reads 'running' as resumable, so a second
  // conductor took the resume branch, never consulted the claim at all, and
  // proceeded to drive a ticket the first one was already mid-phase on. A
  // uniqueness constraint would not have caught it either — the second
  // conductor UPDATEs the row it should never have been given.
  //
  // So: a fresh claim inserts and loses cleanly to whoever inserted first, and a
  // resume has to prove the run is HIS — either already owned, or abandoned by a
  // conductor the fleet no longer sees.
  const claimed = resuming && getRun(runId)
    ? claimOwnership(iid, runId, owner)
    // A journal outlives the database on purpose (state/oneshot.db is a cache),
    // so a resume can arrive with history on disk and no row to own yet.
    : claimTicket(iid, runId, issue.title, owner) === 'claimed';

  if (!claimed) {
    const why = resuming
      ? 'another conductor owns the in-flight run for this ticket'
      : 'another conductor claimed this ticket first';
    log.info(`#${iid} — ${why}`);
    return { runId: '', iid, status: 'refused', reason: why };
  }

  if (decision.kind === 'fresh' && decision.archive) {
    const moved = archiveRun(iid, decision.archive);
    if (moved) {
      log.info(`#${iid} had a ${journalHome?.kind === 'foreign' ? 'run from another project' : 'completed run'} `
        + `— archived to ${moved}`);
    }
  }

  const project = currentProjectKey() ?? undefined;
  let j: RunJournal = resuming ? decision.journal : {
    runId,
    iid,
    project,
    title: issue.title,
    url: issueUrl(iid),
    createdAt: Date.now(),
    status: 'running',
    phases: [],
  };

  if (resuming) {
    j.status = 'running';
    // An unstamped journal proven ours by its ticket url is adopted here.
    if (!j.project && project) j.project = project;
    delete j.blockedWhy;
    delete j.blockedAt;
    writeJournal(j);
    updateRun(runId, {
      status: 'running', ended_at: null, blocked_why: null, owner_seen_at: Date.now(),
    });
    log.banner(`▶ #${iid} ${issue.title}  (resuming ${runId})`);
  } else {
    ensureRunDirs(iid);
    writeJournal(j);
    log.banner(`▶ #${iid} ${issue.title}`);
  }

  const fetched = await fetchTicket(iid);
  if (!fetched) {
    return finish(j, 'aborted', 'could not read the ticket from GitLab');
  }
  const ticket: Ticket = fetched;

  // Re-derived every run, fresh and resumed alike, so a human adding or
  // removing the Review label between conductor restarts takes effect on the
  // next claim rather than freezing whatever it was when the run started.
  // Stored on the journal (not just held locally) because the pure-code
  // `merge` phase has no ticket object of its own to read labels from.
  // Label OR guarded paths. On a fresh run only the label can be known here —
  // nothing has declared a file yet — so the path half is re-evaluated at each
  // gate below and persisted when it fires, which is what lets the pure-code
  // `merge` phase honour a gate that no label ever asked for.
  const reviewMode = reviewAllRuns() || reviewLabelPresent(ticket.labels)
    || gatesApply(ticket.labels, declaredFiles(readArtifact(iid, 'plan.json'),
      readArtifact(iid, 'implement.json'))).on;
  if (j.reviewMode !== reviewMode) { j = updateJournal(iid, { reviewMode }) ?? j; }

  // Waiting on a person to merge is the one park where re-entering the
  // pipeline costs more than it can possibly learn. MERGE_POLL_MS spares the
  // merge phase its GitLab round trip, but the tick still walks the whole
  // phase list to reach it, and every phase without a recorded success is
  // re-attempted on the way — a `skip`-on-fail phase like `recall` burns a
  // full model lap per tick, against a decision measured in hours. So the
  // window gates the RUN, not just the API call: until it is due, this
  // returns exactly where it left off, having spent nothing.
  //
  // Bounded to before `merge` records a success, so a later park (the qa
  // gate, which wants a prompt re-check every tick) is never held behind a
  // merge poll that has already served its purpose. Removing the Review
  // label still releases it immediately — `reviewMode` is re-derived above,
  // and this is skipped the moment it reads false.
  if (!handoffAtMerge()) {
    const dueIn = mergePollWait({
      wasParked, reviewMode, dryRun: DRY_RUN, lastCheckAt: j.humanMergeCheckAt,
      mergeSucceeded: phaseSucceeded(iid, 'merge'), now: Date.now(),
    });
    if (dueIn !== null) {
      log.info(`#${iid} parked on a human merge — next check in ${Math.ceil(dueIn / 60_000)}m`);
      // Through finish(), not a bare return: the claim above has already
      // flipped the journal and the run row to 'running'. Leaving them there
      // would hold a dispatch slot with no phase behind it — the exact
      // starvation a park exists to avoid.
      return finish(j, 'parked', parkedWhy ?? 'awaiting a human merge');
    }
  }

  // The Slack card is posted once and edited in place for the rest of the run.
  if (!j.slackTs) {
    const ts = await postCard(cardState(j));
    if (ts) { j.slackTs = ts; writeJournal(j); updateRun(runId, { slack_ts: ts }); }
  }

  // The cross-machine claim (lib/claims.ts). The SQLite claim above proves
  // this ticket is ours on THIS machine; nothing on another laptop can see
  // that row. The claim note is the half every conductor can see, and the
  // rule is the oldest live note owns the ticket.
  //
  // Post, then WAIT before trusting it. Two conductors that scanned the same
  // tick post within the same second, and whichever re-reads first would see
  // only its own note and proceed. The settle window is how long a
  // simultaneous claimant's note is given to land before the decision is
  // made; after it, oldest wins and the loser deletes its note and stands
  // down. A resume whose own claim is still live re-asserts nothing — it only
  // re-checks that it is still the oldest.
  if (!DRY_RUN) {
    // Trust the journal's own record before asking issueNotes() to find it
    // again in a haystack sized for a different caller's needs. issueNotes()
    // returns only the newest hundred comments — fine for the things that
    // scan a bounded recent tail, but a claim note this run posted hours ago
    // ages out of that window the moment a busy ticket (a `--follow` watch
    // especially) accrues a hundred comments after it. The scan then finds
    // no claim of ours, mineLive reads false, and the run reposts — a note
    // that itself ages out a few ticks later, so it reposts again, visibly,
    // in the ticket's own thread. A direct lookup by id has no window: if
    // j.claimNoteId still resolves to a note that still names this run, the
    // claim is live, full stop, and nothing here needs re-deriving it from a
    // list.
    let mineLive = false;
    if (j.claimNoteId !== undefined) {
      const mine = await getIssueNote(iid, j.claimNoteId);
      mineLive = mine.ok && (mine.data?.body ?? '').includes(claimMarker(runId));
      if (!mineLive) j.claimNoteId = undefined;
    }
    if (!mineLive) {
      const posted = await addIssueNote(iid, claimNoteBody(runId, operatorName()));
      if (posted.ok && posted.data) {
        j.claimNoteId = posted.data.id;
        writeJournal(j);
      }
      await sleep(settleMs(), opts.signal);

      // Settled when the note was first posted — nothing that landed since
      // can be older than it, so a run whose own note the fast path just
      // confirmed has no later claim to yield to and needs no ownership
      // re-scan. Only a run that just (re-)posted, or found no journal
      // record at all, still needs this to find out where it landed.
      const after = await readOwnership(iid);
      if (!after) {
        log.warn(`#${iid} — could not read the ticket's claims; proceeding on the local claim alone`);
      } else if (after.earliest && after.earliest.runId !== runId) {
        // Lost. Not an error and not a block: the ticket is somebody's, and the
        // scan will skip it for as long as their claim is live. Take our note
        // off so the ticket shows one owner, then stand down with the leases
        // released. 'aborted' resumes if their claim ever goes stale.
        if (j.claimNoteId) {
          const del = await deleteIssueNote(iid, j.claimNoteId);
          if (!del.ok) {
            log.warn(`#${iid} — claim note ${j.claimNoteId} left on the ticket: ${del.error ?? del.kind}`);
          }
          j.claimNoteId = undefined;
          writeJournal(j);
        }
        const who = after.earliest.author ? ` (${after.earliest.author})` : '';
        log.warn(`#${iid} — yielding: run ${after.earliest.runId}${who} claimed this ticket first`);
        logEvent('claim_yielded', { iid, to: after.earliest.runId, author: after.earliest.author }, { runId });
        return finish(j, 'aborted', `yielded — run ${after.earliest.runId}${who} claimed this ticket first`);
      }
    }
  }

  // Worktree is leased lazily: phases 0-3 do not need one, and leasing early
  // would hold it through 40 minutes of research for nothing.
  // Validate, do not trust. A journal survives a crash, a manual cleanup, or a
  // `git worktree prune`, so a resumed run can carry a path that no longer
  // exists — and passing a missing cwd to the SDK surfaces as the maximally
  // confusing `spawn node ENOENT`, which looks like a broken PATH. Which CLONE
  // it was cut from does not matter — any clone of this project pushes to it —
  // but one that is provably a checkout of another project is dropped here,
  // and the first phase that needs a worktree leases one from WORK_REPO.
  const recorded = worktreeToResume(j, journalHome, join(WT_ROOT, worktreeName(iid, runId)));
  if (recorded.kind === 'block') return finish(j, 'blocked', recorded.why);
  if (recorded.kind === 'gone') log.warn('recorded worktree is gone — re-leasing', { was: recorded.was });
  if (recorded.kind === 'drop') {
    log.warn(`#${iid} — ${recorded.why}; dropping it and re-leasing from WORK_REPO`, { was: recorded.was });
    j = updateJournal(iid, { worktree: undefined }) ?? j;
    updateRun(runId, { worktree: null });
  }
  let worktree: string | undefined = recorded.kind === 'keep' ? recorded.worktree : undefined;
  // A RESUMED run never leases: ensureLeases() only calls leaseWorktree() when
  // `worktree` is unset, and the line above just set it from the journal. So
  // the seeding that composes `.claude` — the skills, rules and agents every
  // phase reasons with — ran once, whenever this worktree was first created,
  // and never again. A worktree that outlives a change to those files keeps
  // serving the old ones, and a run resumed after an approval gate is exactly
  // that case. Re-seed here: it is idempotent by construction, and it is the
  // only point on the resume path that sees the worktree before a phase does.
  if (worktree) seedWorktree(worktree);
  // The journal remembers the port; the lease table says whether this run still
  // HAS it. finish() releases the lease on every park and stop, so a resumed run
  // holds nothing until it leases again — and until it does, the number in the
  // journal may be another run's. It is kept only as a preference (the worktree
  // was brought up on it), honoured when the port is still free.
  const preferredPort = j.port;
  let port: number | undefined = j.port !== undefined && portHeldBy(runId) === j.port ? j.port : undefined;
  /** One background bring-up per run, whether the worktree was leased now or resumed. */
  let appStarting = false;
  const branch = j.branch ?? branchFor(cfg.branches.prefix, iid, issue.title);

  const prior: Record<string, Record<string, unknown> | null> = {};

  // Before the first phase, not only after one. A resumed run may be carrying
  // artifacts from a session that predates the publisher, and a plan nobody can
  // see is a plan nobody can object to.
  await publishPending({ iid, runId, journal: j });
  j = readJournal(iid) ?? j;
  /** Phases that must re-run even though they already succeeded — a cycle writes this. */
  const forced = new Set<string>();
  /**
   * What the last remediation concluded, in words a person can act on. Carried
   * out of band because it belongs in the BLOCKED reason — the ticket note is
   * the only thing a human reads after a run stops, and "qa failed" without
   * "and here is what the machine already ruled out" wastes the attempt.
   */
  let remediationNote = '';

  // A review-feedback round that lost the process anywhere in its fix lap —
  // before implement succeeded, or after implement but before review, verify
  // or mr re-ran. `forced` above is in memory only, so without this a resume
  // would skip straight past whichever of those phases still holds a
  // pre-round record, and merge would answer reviewers about code nobody
  // re-reviewed, re-verified, or even re-pushed.
  {
    const from = list.findIndex((p) => p.name === 'implement');
    const to = list.findIndex((p) => p.name === 'merge');
    const window = from !== -1 && to !== -1
      ? list.slice(from, to).filter((p) => p.name !== 'testcases' && !p.onDemand).map((p) => p.name)
      : [];
    for (const name of phasesOwedByRound(j.mrFeedback, j.phases, window)) forced.add(name);
  }

  // The delivery-zone map, read once per run and only for a ticket the guard
  // holds to it (src/conductor/zoneguard.ts). Null for every other ticket, and
  // for every ticket while config/project.json carries no `zones` block.
  const zoneRead = zoneGuardApplies(ticket.labels) ? loadZoneMap() : null;

  const researchIdx = list.findIndex((p) => p.name === 'research');
  let i = 0;
  while (i < list.length) {
    const phase = list[i]!;

    // Checked at the top as well as after each phase: an abort that arrives
    // while a code phase is running must not be spent starting the next one.
    if (opts.signal?.aborted) {
      return finish(j, 'aborted', 'the conductor asked this run to stop');
    }

    // A characterization-test ticket is a person's work (src/conductor/zoneguard.ts):
    // stopped before any phase, code or session, can touch it.
    const refused = refusedTicket(ticket.labels);
    if (refused) {
      log.warn('refused ticket', { iid, reason: refused });
      logEvent('zone_refused', { iid }, { runId: j.runId });
      return finish(j, 'blocked', refused);
    }

    // A map the guard cannot judge by stops the run here, before any session.
    // Read first at implement, it cost recall, research and plan to learn that
    // the map was never there.
    if (zoneRead && 'error' in zoneRead) return stopForZone(zoneVerdict(ticket.labels, [], zoneRead));

    // On-demand phases are stepped over before anything else looks at them:
    // they are invoked by name when something needs them, so an unimplemented
    // one must not stop the run the way a scheduled one does, and a resume must
    // not walk into one because it has no succeeded record.
    if (phase.onDemand) {
      i += 1;
      continue;
    }

    // The Not a Bug gate — between `research` and whatever follows it.
    //
    // Research could not reproduce the reported bug. That verdict no longer
    // labels the ticket by itself: stopping a real bug as Not a Bug silently
    // drops a defect someone reported, and a reproduction that missed the
    // reporter's data, role or environment looks exactly like a correct one.
    // So a QA reviewer sees the evidence first. `approved` labels the ticket
    // and stops the run; anything else is the context research missed, and
    // research runs again with it in its prompt (see reproductionBlock).
    //
    // Checked before shouldSkip so a resume parked here lands on it whichever
    // phase follows research, and latched by `approved`: a person who later
    // overrules the label (remove it, add the entry label back) resumes into
    // `plan` rather than being asked again.
    if (researchIdx !== -1 && i === researchIdx + 1 && bugReproductionEnabled() && !j.notABugApproval?.approved) {
      const decision = notABugDecision(prior.research ?? readArtifact(iid, 'research.json'));
      if (decision.stop) {
        const gate = await checkApprovalGate({
          iid,
          gate: 'notABug',
          requestBody: notABugApprovalRequestBody(decision.repro, cfg.labels.notABug || undefined),
          attachments: reproAttachments(iid, decision.repro.evidence),
        });
        j = readJournal(iid) ?? j;
        if (gate.verdict === 'unavailable') return finish(j, 'blocked', NOT_A_BUG_UNAVAILABLE);
        if (gate.verdict === 'pending') {
          return finish(j, 'parked',
            'awaiting Not a Bug confirmation — a QA reviewer comments `approved` on the ticket to '
            + 'close it as Not a Bug, or comments what was missed to have it reproduced again');
        }
        if (gate.verdict === 'feedback') {
          forced.add('research');
          i = researchIdx;
          continue;
        }
        const reason = await declareNotABug(iid, ticket.title, runId, decision.repro);
        return finish(j, 'aborted', reason);
      }
    }

    // A phase with no implementation STOPS the run — including 'code' phases.
    // Skipping them would let a run reach the end without merging or deploying
    // and still be labelled Ready For Deployment, which is the worst possible
    // failure mode: silent success on work that never happened.
    if (!isImplemented(phase.name) && !CODE_PHASES[phase.name]) {
      log.warn(`phase '${phase.name}' is not implemented yet — stopping here`);
      return finish(j, 'blocked',
        `not built yet: phase '${phase.name}'. Implemented so far: ` +
        `${list.filter((p) => isImplemented(p.name) || CODE_PHASES[p.name]).map((p) => p.name).join(' → ')}`);
    }

    // Whether every file this run declares and commits sits in a green area,
    // judged on this pass by the zone check below. The plan and test-case
    // gates read it through gatesApply: a green ticket is not asked for
    // approval under the every-run posture. False wherever the guard is off
    // or no check is due, so nothing is lifted on a ticket the guard never
    // judged.
    let greenZone = false;

    // The delivery-zone guard (src/conductor/zoneguard.ts), ahead of every code
    // phase and every gate. At implement, over what the plan declares, before
    // the plan gate asks anyone to approve it. On every pass after implement has
    // succeeded, over what the branch really carries: this used to wait for the
    // loop to land on `review`, which it skips whenever review runs inside the
    // testcases group, and by then mr-open had pushed the branch anyway. Both
    // read the branch from git, because a branch re-attached from an earlier
    // run can carry commits the plan and this run's reports never mention.
    if (zoneRead) {
      const due = zoneCheckDue(list, i, (name) => phaseSucceeded(iid, name));
      if (due) {
        let zone: ZoneVerdict;
        try {
          const declared = declaredFiles(prior.plan ?? readArtifact(iid, 'plan.json'),
            due === 'diff' ? prior.implement ?? readArtifact(iid, 'implement.json') : null);
          const changed = branchFiles(branch, { repo: worktree });
          zone = zoneVerdict(ticket.labels, changed && [...declared, ...changed], zoneRead);
        } catch (err) {
          // A throw here used to escape runTicket with no finish(): the ticket kept
          // Loop, got no note, and threw again on every scan. A stop says why.
          zone = {
            applies: true, violations: [], unreadable: `the zone guard failed (${(err as Error).message})`, green: false,
          };
        }
        if (zone.unreadable || zone.violations.length) return stopForZone(zone);
        greenZone = zone.green;
      }
    }

    // Before the settled check: an MR somebody already merged is still the
    // team's to mark, so a handed-off run labels it the same either way.
    if (phase.name === 'merge' && handoffAtMerge()) return handOff();

    if (CODE_PHASES[phase.name]) {
      const settled = CODE_PHASE_SETTLED[phase.name];
      if (settled?.({ iid, runId, journal: j, prior })) {
        prior[phase.name] = readArtifact(iid, phase.artifact ?? `${phase.name}.json`);
        log.info(`skip ${phase.name} — nothing left to do`);
        i += 1;
        continue;
      }
      const control = await runCodePhase(phase, i);
      if (control.kind === 'stop') {
        const resumeAt = await resumeAfterRemediation(control, phase.name);
        if (resumeAt === null) return finish(j, control.status, stopReason(control));
        i = resumeAt;
        continue;
      }
      i = nextIndex(control, i, i, list, forced);
      continue;
    }

    if (shouldSkip(phase)) {
      prior[phase.name] = readArtifact(iid, phase.artifact ?? `${phase.name}.json`);
      log.info(`skip ${phase.name} — already succeeded this run`);
      i += 1;
      continue;
    }

    // A verify verdict already on record is acted on, not earned again by
    // re-running the case list (recordedVerifyVerdict). Not when a cycle has
    // just forced verify: that IS the re-run the verdict asked for.
    if (phase.name === 'verify' && !forced.has('verify')) {
      const recorded = await resumeRecordedVerify(phase, i);
      if (recorded !== undefined) {
        if (recorded === null) { i += 1; continue; }
        if (recorded.kind === 'stop') {
          const resumeAt = await resumeAfterRemediation(recorded, phase.name);
          if (resumeAt === null) return finish(j, recorded.status, stopReason(recorded));
          i = resumeAt;
          continue;
        }
        i = nextIndex(recorded, i, i, list, forced);
        continue;
      }
    }

    // The Design label's design-approval gate — between `design` and `plan`.
    //
    // It sits BEFORE `plan` rather than after it for the same reason the
    // test-case gate sits before `review`: this is the last point at which
    // approving still changes everything downstream. A design agreed here is
    // what `plan` plans and `implement` builds; the same approval taken after
    // the plan existed would be approving a picture of something already
    // decided.
    //
    // A design that found no UI to draw (`applicable: false`) never arms it.
    // Someone labels optimistically, or the ticket turns out backend-only, and
    // a mislabelled ticket should cost a re-read of one artifact rather than a
    // person — the same posture `bugReproduction` takes on 'inconclusive'.
    const design = prior.design ?? null;
    const designNeedsSignoff = design !== null && (design as { applicable?: unknown }).applicable !== false;
    // `!approved` alone armed this gate exactly once. Anything that rewrote
    // design.json after the sign-off -- a forced re-run, a resumed run
    // re-executing the phase -- inherited the approval silently, and plan then
    // built to a design no human had seen. approvalCovers() re-arms the gate on
    // a proven mismatch; an approval stamped before digests existed carries no
    // digest and still counts as covering, so in-flight runs are untouched.
    const designApprovalStale = !approvalCovers(j.designApproval, design);
    if (phase.name === 'plan' && phaseSucceeded(iid, 'design')
      && designGateApplies(ticket.labels) && designNeedsSignoff
      && (!j.designApproval?.approved || designApprovalStale)) {
      if (designApprovalStale) {
        log.warn(`design.json changed since its approval on #${iid} — re-arming the design gate`);
        j = rearmGate(iid, 'design') ?? j;
      }
      const designIdx = list.findIndex((p) => p.name === 'design');
      const evalCtx: DesignEvalCtx = {
        surfaces: researchSurfaces(prior.research ?? null),
        repoDir: worktree ?? WORK_REPO,
      };
      const approval = j.designApproval;
      // `asking` is "the gate is about to post a request comment": it has none
      // standing, or the design has been rewritten under the one it has — which
      // is the state a rejected-and-redrawn design arrives in, since feedback
      // clears requestNoteId. Every one of those comments is graded first, and
      // the attachment list graded here is the SAME array the gate uploads, so
      // what was checked is what the reviewer gets.
      const asking = approval?.requestNoteId == null || !requestCovers(approval, design);
      const attachments = designAttachments(iid, design);
      if (asking && designIdx !== -1 && validateDesignRequest(iid, j, design, evalCtx, attachments)) {
        forced.add('design');
        i = designIdx;
        continue;
      }
      const gate = await checkApprovalGate({
        iid,
        gate: 'design',
        requestBody: designApprovalRequestBody(iid, design),
        subject: design,
        attachments,
        onApproved: async () => { await addIssueNote(iid, designApprovedRecordBody(design)); },
      });
      j = readJournal(iid) ?? j;
      if (asking && j.designApproval?.requestNoteId != null && j.designHtmlRepair) {
        j = updateJournal(iid, { designHtmlRepair: undefined }) ?? j;
      }
      if (gate.verdict === 'unavailable') return finish(j, 'blocked', GATE_UNAVAILABLE);
      if (gate.verdict === 'pending') {
        return finish(j, 'parked',
          'awaiting design approval — a dev reviewer comments `approved` on the ticket to continue, '
          + 'or comments there what to change to have the design redrawn');
      }
      if (gate.verdict === 'feedback') {
        if (designIdx !== -1) {
          forced.add('design');
          i = designIdx;
          continue;
        }
      }
      // 'approved' (or 'design' somehow absent from the list) — fall through
      // into 'plan' below, which now reads design.json as its specification.
    }

    // The Review label's plan-approval gate — opt-in, additive, and checked
    // only once per run: `planApproval.approved` latches true and every later
    // pass (including an ordinary review/verify cycle back to `implement`)
    // skips straight past this. One quick GitLab read, never a loop — see
    // src/conductor/reviewgate.ts's file header for why, and for why the
    // ticket rather than Slack is what this polls.
    const planGate = gatesApply(ticket.labels, declaredFiles(prior.plan ?? null, null),
      greenZone && !gateAsked(j.planApproval));
    const planGateDue = phase.name === 'implement' && phaseSucceeded(iid, 'plan') && !j.planApproval?.approved;
    if (planGateDue) announceLift('plan', planGate);
    if (planGateDue && planGate.on) {
      if (planGate.hits.length && !j.reviewMode) {
        j = updateJournal(iid, { reviewMode: true }) ?? j;
        log.warn('review gates armed by guarded paths, not by the label', { iid, hits: planGate.hits });
      }
      // The gate note points at the plan note publish.ts posts. Arming before
      // that note exists — a transient GitLab failure left `plan` unpublished —
      // would post an approval ask pointing at nothing, and the plan would land
      // BELOW it on the next tick's publish. Ensure the plan is published first;
      // if it still is not, park and let the next tick retry rather than ask.
      if (!(j.published ?? []).includes('plan')) {
        await publishPending({ iid, runId, journal: j });
        j = readJournal(iid) ?? j;
        if (!(j.published ?? []).includes('plan')) {
          return finish(j, 'parked', 'waiting to publish the plan to the ticket before asking for approval');
        }
      }
      const planNoteId = j.publishedNotes?.plan;
      const gate = await checkApprovalGate({
        iid,
        gate: 'plan',
        requestBody: planApprovalRequestBody(triggerLine(planGate), {
          migrations: (prior.plan as { migrations?: unknown } | null)?.migrations === true,
          planNoteUrl: planNoteId ? `${issueUrl(iid)}#note_${planNoteId}` : undefined,
        }),
        trigger: planGate,
        onApproved: async () => { await addIssueNote(iid, planApprovedRecordBody()); },
      });
      j = readJournal(iid) ?? j;
      if (gate.verdict === 'unavailable') return finish(j, 'blocked', GATE_UNAVAILABLE);
      if (gate.verdict === 'pending') {
        return finish(j, 'parked',
          'awaiting plan approval — a dev reviewer comments `approved` on the ticket to continue, ' +
          'or comments feedback there to have the plan revised');
      }
      if (gate.verdict === 'feedback') {
        const planIdx = list.findIndex((p) => p.name === 'plan');
        if (planIdx !== -1) {
          forced.add('plan');
          // The revised plan.json must be republished — the FIRST plan
          // already occupies the 'plan' key in `published`, so publishPending
          // would otherwise never post the reviewer's requested revision to
          // the ticket. This is the ordinary, Review-label-agnostic publish
          // flow (src/lib/publish.ts) doing what it always does; the gate
          // itself only ever posts its own request comment.
          const withoutPlan = (j.published ?? []).filter((k) => k !== 'plan');
          j = updateJournal(iid, { published: withoutPlan }) ?? j;
          i = planIdx;
          continue;
        }
      }
      // gate.verdict === 'approved' (or 'plan' is somehow absent from the
      // configured phase list) — fall through into 'implement' below.
    }

    // The Review label's test-case gate, sitting after phase 4 (`testcases`)
    // and before phase 5 (`review`).
    //
    // A reply is routed by what it ASKS FOR, and the two answers need different
    // machinery. A reviewer who signs off while naming one more case is asking
    // for an APPEND, and `appendEdgeCases` is exactly right for it: the list
    // they approved plus the case they added, no session, no cost. A reviewer
    // who replies instead of approving is asking for a REVISION — "TC-05 is
    // removed and replaced by the three cases below" — and append is the one
    // verb that cannot express it. Appending that sentence produced a case
    // reading `Verify that TC-05 is removed and replaced by...` while TC-05
    // itself stayed, and took the list from 20 cases to 44.
    //
    // So feedback cycles the phase, the way the plan gate already does: the
    // `testcases` session re-enters with the reviewer's words in its prompt and
    // its skill loaded, and re-authors the list. The editing rules live in
    // erp-ticket-test-plan, which is instruction for a MODEL — and until the
    // phase re-ran there was no model on this path to read them.
    //
    // Placed here rather than after `qa` so that approval still has leverage:
    // everything a reviewer adds is carried into `review`, the MR and the `qa`
    // run that follows. Taken after `qa`, the same reply would land on merged
    // code and could only become a follow-up ticket.
    const caseGate = gatesApply(ticket.labels,
      declaredFiles(prior.plan ?? null, prior.implement ?? null), greenZone && !gateAsked(j.testcasesApproval));
    const caseGatePending = caseGate.on && !j.testcasesApproval?.approved;
    // Said where the decision bites: at testcases, whose group folds review in
    // when nothing is pending, and at review when the loop lands on it alone.
    if ((phase.name === 'testcases' || phase.name === 'review') && !j.testcasesApproval?.approved) {
      announceLift('testcases', caseGate);
    }
    if (phase.name === 'review' && phaseSucceeded(iid, 'testcases') && caseGatePending) {
      const cases = (prior.testcases as { cases?: TestCase[] } | null)?.cases ?? [];
      if (caseGate.hits.length && !j.reviewMode) {
        j = updateJournal(iid, { reviewMode: true }) ?? j;
        log.warn('review gates armed by guarded paths, not by the label', { iid, hits: caseGate.hits });
      }

      let roundFeedback = '';
      const gate = await checkApprovalGate({
        iid,
        gate: 'testcases',
        requestBody: testcasesApprovalRequestBody(cases, triggerLine(caseGate),
          ((prior.testcases as { leftOut?: unknown } | null)?.leftOut as string[] | undefined) ?? []),
        trigger: caseGate,
        // Appending runs on EVERY round that carried replies, approved or
        // not, and always before onApproved — a reviewer who lists an edge
        // case and signs off in the same breath gets the case recorded and
        // the audit note built from the list that now contains it.
        // Recorded, not applied: which of the two routes this round takes is
        // not knowable until the verdict is, because an `approved` later in
        // the same round turns the very same text from a revision request
        // into an addition.
        onFeedback: async (feedback) => { roundFeedback = feedback; },
        onApproved: async () => {
          // Signed off WITH a case named in the same breath — the append case,
          // and it must land before the audit note so the record shows the
          // list that was actually approved.
          if (roundFeedback) {
            const updated = appendEdgeCases(iid, roundFeedback);
            if (updated) prior.testcases = { ...(prior.testcases ?? {}), cases: updated };
          }
          const finalCases = (readArtifact<{ cases?: TestCase[] }>(iid, 'testcases.json')?.cases) ?? cases;
          await addIssueNote(iid, testcasesApprovedRecordBody(finalCases));
        },
      });
      j = readJournal(iid) ?? j;
      const casesIdx = list.findIndex((p) => p.name === 'testcases');
      const route = testcaseGateRoute(gate.verdict, casesIdx !== -1);
      if (route === 'blocked') return finish(j, 'blocked', GATE_UNAVAILABLE);
      if (route === 'revise') {
        forced.add('testcases');
        // The revised list must be republished: the first list already holds
        // the 'testcases' key in `published`, so publishPending would never
        // post the revision the reviewer asked for. Same reasoning, and the
        // same two lines, as the plan gate above.
        const withoutCases = (j.published ?? []).filter((k) => k !== 'testcases');
        j = updateJournal(iid, { published: withoutCases }) ?? j;
        i = casesIdx;
        continue;
      }
      if (route === 'park') {
        return finish(j, 'parked',
          'awaiting test-case approval — a QA reviewer comments `approved` on the ticket to ' +
          'continue to `review`, or comments changes to have the list revised');
      }
      // gate.verdict === 'approved' — fall through into 'review' below.
    }

    // The code review, when it runs as threads on the merge request. One entry
    // point for every way of arriving here — a first pass, a forced re-check
    // after a verify fix, a resume, a tick of a parked run — because the loop
    // reads where it stands from the MR and its ledger, never from how it got
    // here. After the test-case gate above, which still holds it back.
    if (phase.name === 'review' && reviewThreads()) {
      const recordsBefore = j.phases.length;
      const control = await driveReviewLoop(phase, i);
      forced.delete(phase.name);
      j = readJournal(iid) ?? j;
      // Only when the pass did something. A parked review is re-entered every
      // tick to read the merge request, and a card update from a journal the
      // claim has just flipped to 'running' would show a waiting run as working.
      if (j.phases.length !== recordsBefore) {
        await updateCard(j.slackTs ?? '', cardState(j));
        await publishPending({ iid, runId, journal: j });
      }
      if (opts.signal?.aborted) return finish(j, 'aborted', 'the conductor asked this run to stop');
      if (control === null) { i += 1; continue; }
      if (control.kind === 'stop') {
        const resumeAt = await resumeAfterRemediation(control, phase.name);
        if (resumeAt === null) return finish(j, control.status, stopReason(control));
        i = resumeAt;
        continue;
      }
      i = nextIndex(control, i, i, list, forced);
      continue;
    }

    // A group is the maximal run of CONSECUTIVE phases with the same marker
    // that are all about to run. A skipped or unimplemented member ends the
    // group rather than being stepped over — a group must stay a contiguous
    // slice of the list, or the index arithmetic behind cycle stops meaning
    // anything.
    const members = [i];
    if (phase.group) {
      for (let k = i + 1; k < list.length; k += 1) {
        const next = list[k]!;
        if (next.group !== phase.group || next.kind !== 'session') break;
        if (!isImplemented(next.name) || shouldSkip(next)) break;
        // Batching 'review' in with 'testcases' would run it before the loop
        // ever visits 'review' on its own — the only place the gate above
        // fires. Hold it back so the next iteration lands on it solo.
        if (next.name === 'review' && caseGatePending) break;
        // Nor when the review is the thread loop: that is several sessions the
        // loop sequences itself, and it is entered where the loop lands on
        // `review` alone, just below the gate.
        if (next.name === 'review' && reviewThreads()) break;
        members.push(k);
      }
    }

    for (const k of members) {
      const p = list[k]!;
      // The lap goes to checkQuota because the per-phase budget bounds ONE
      // attempt, and this is the only place that knows which attempt is about
      // to run. Without it a phase on its third lap is measured against a
      // one-lap allowance its two failures have already spent, and the run is
      // blocked for budget when what it actually needs is the retry the phase
      // config promises it.
      const quota = checkQuota(runId, p.name, lapsOf(iid, p.name));
      if (!quota.allowed) return finish(j, 'blocked', `quota: ${quota.reason}`);
      const leaseError = ensureLeases(p);
      if (leaseError) return finish(j, 'blocked', leaseError);
      // Straight to finish(), not through the control flow: a missing account
      // is a credential nobody provisioned, which remediation hands back
      // anyway — spending an Opus session to say so is the cost this avoids.
      if (p.name === 'verify' && !DRY_RUN && worktree) {
        const login = await checkTestLogin(worktree);
        if (login.ok === false) {
          return finish(j, 'blocked', `verify: ${login.reason.replace('<iid>', String(iid))}`);
        }
        if (login.ok === null) {
          log.warn('test login not pre-checked — verify will find out for itself', { why: login.reason });
        } else {
          log.ok(`test login ${login.email} is provisioned`);
        }
      }
    }

    const running = members.map((k) => list[k]!.name);
    await updateCard(j.slackTs ?? '', cardState(j, running));
    // owner_seen_at travels with every phase transition, not only with the
    // conductor's own tick. It is what tells the rest of the fleet that this row
    // belongs to something still breathing — and a phase boundary is the most
    // honest moment to say so, because it is the last one this run is certain to
    // reach before it spends ninety minutes inside a session.
    updateRun(runId, {
      phase: running.join(' + '), status: 'running', owner_seen_at: Date.now(),
    });
    if (running.length > 1) log.phase(`running ${running.join(' + ')} concurrently`);

    const results = await Promise.all(members.map((k) => runOne(list[k]!, k)));

    // A check phase's own account of itself is not evidence. Overrule it before
    // anything is recorded, so the journal and the card show the verdict the
    // conductor reached rather than the one the session reported.
    // Salvage below must never hand back a verdict the conductor just overruled:
    // verify-partial.json can be a previous lap's, and reading its passes as
    // this session's would turn "ran nothing" back into a green phase.
    const overruled = new Set<PhaseResult>();
    for (const r of results) {
      // The MR is a mechanical API call wearing a session's clothes, and this
      // pipeline already learned what happens when it is left to a tool the
      // session might not hold: a phase that pushed its branch, could not open
      // a merge request, and stopped the whole run one step short of the merge.
      // The judgement in this phase is the title and the description; issuing
      // the POST is not. So if the session did not come back with an MR, the
      // conductor opens it — over the same REST path it uses for labels and
      // merging, which needs no MCP server at all.
      if (r.cfg.name === 'mr' && !DRY_RUN) {
        const mrIid = Number(r.out.data?.mrIid ?? 0);
        if (!r.out.ok || !mrIid) {
          const made = await ensureMergeRequest(r.out.data);
          if (made) {
            r.out.ok = true;
            r.out.blocked = null;
            r.out.data = made;
            writeArtifact(iid, r.cfg.artifact ?? 'mr.json', made);
            log.ok(`mr opened by the conductor — ${made.mrUrl}`);
          }
        }
      }

      // A scoped re-run (QA's corrected steps for a `missing-steps` case) ran
      // ONLY the rescoped case(s). Merge their fresh results back over the FULL
      // pre-scope list — snapshotted to verify-prescope.json before the re-run,
      // because the scoped session already overwrote verify.json with just the
      // rescoped case (phase.ts writes the artifact on return). Done before the
      // overrules and failedCases() below, so they see every case, not one.
      if (r.cfg.name === 'verify' && r.out.ok && (j.verifyRescopeCases?.length)) {
        const scope = new Set(j.verifyRescopeCases);
        const baseline = readArtifact<{ results?: CaseResult[] }>(iid, 'verify-prescope.json')?.results
          ?? readArtifact<{ results?: CaseResult[] }>(iid, 'verify.json')?.results ?? [];
        const fresh = (r.out.data?.results ?? []) as CaseResult[];
        const merged = mergeScopedVerify(baseline, fresh, scope);
        r.out.data = { ...r.out.data, results: merged };
        writeArtifact(iid, r.cfg.artifact ?? 'verify.json', r.out.data);
        j = updateJournal(iid, { verifyRescopeCases: [] }) ?? j;
        log.phase(`verify merged ${scope.size} re-run case(s) back into the ${baseline.length}-case list`, { iid });
      }

      // A person's ruling on a case holds for the rest of the run (applyStandingDecisions).
      if (r.cfg.name === 'verify' && r.out.ok && j.verifyCaseDecisions?.length) {
        const standing = applyStandingDecisions((r.out.data?.results ?? []) as CaseResult[], j.verifyCaseDecisions);
        if (standing.applied.length) {
          r.out.data = { ...r.out.data, results: standing.results };
          writeArtifact(iid, r.cfg.artifact ?? 'verify.json', r.out.data);
          log.phase(`verify kept QA's earlier ruling on ${standing.applied.join(', ')}`, { iid });
        }
      }

      // A verify that executed the list but passed NOTHING is not a green
      // phase, whatever its structured output says. Zero passes with blocked
      // cases means the environment (or the change) is broken end to end, and
      // letting it through is how unverified code reaches an MR with a
      // clean-looking card. Hard stop — cycling to implement would burn an
      // Opus lap on what is almost never a code problem.
      //
      // Except when it executed nothing. A list that is ALL 'skipped' is not a
      // verdict on the environment or the change — it is a session that spent
      // its budget before the first case (observed: the whole lap went on
      // server bring-up, and the block said the change was "broken end to end"
      // when the servers it left behind were answering correctly). That is the
      // shape of an infra death, so it takes the free re-attempt, and only a
      // session that keeps running nothing reaches a person — told the truth.
      if (r.cfg.name === 'verify' && r.out.ok) {
        const res = (r.out.data?.results ?? []) as Array<{ result: string; evidence?: string }>;
        const passes = res.filter((x) => x.result === 'pass').length;
        const skipped = res.filter((x) => x.result === 'skipped').length;
        if (res.length > 0 && skipped === res.length) {
          const first = String(res[0]?.evidence ?? '').split('\n')[0]!.slice(0, 200);
          const ranNothing = `verify ran none of its ${res.length} case(s) — every one is recorded ` +
            `'skipped', so nothing about the change was tested${first ? ` (${first})` : ''}`;
          r.out.ok = false;
          r.out.error = ranNothing;
          overruled.add(r);
          if (infraAttemptsOf(iid, 'verify') < MAX_INFRA_ATTEMPTS) {
            r.out.infra = true;
            log.warn(`verify overruled — ${ranNothing}`);
          } else {
            r.hardStop = `${ranNothing}. It has now done that ${MAX_INFRA_ATTEMPTS + 1} times, so ` +
              'the cause is outside the session: read the evidence above and the verify transcript.';
            log.error(`verify overruled — ${r.hardStop}`);
          }
        } else if (res.length > 0 && passes === 0) {
          const failed = res.filter((x) => x.result === 'fail').length;
          const blocked = res.filter((x) => x.result === 'blocked').length;
          const preExisting = res.filter((x) => x.result === 'pre-existing').length;
          r.out.ok = false;
          overruled.add(r);
          r.hardStop = `verify recorded ${res.length} case(s) — ${failed} failed, ` +
            `${blocked} blocked, ${skipped} skipped` +
            `${preExisting ? `, ${preExisting} pre-existing` : ''} — and NONE passed. An ` +
            'all-negative local run means the environment or the change is broken end to end, and ' +
            'neither is something a merge should ride through. A human decides whether the ' +
            'demo-server QA gate alone is acceptable for this ticket.';
          r.out.error = r.hardStop;
          log.error(`verify overruled — ${r.hardStop}`);
        }
      }

      // The overrule's mirror image. A verify session that dies at its turn cap
      // returns no structured output, and without this the cycle re-pays an
      // implement and a review lap for what was only the session's budgeting.
      // The prompt has it rewrite verify-partial.json after every case, so a
      // dead session's evidence survives it: salvage the recorded results,
      // mark everything it never reached as skipped, and let the pipeline
      // continue.
      //
      // This used to be underwritten by `qa`, which re-ran the whole list
      // against the deployed build; with the pipeline ending at the merge,
      // nothing re-runs the cases a dead session never reached. What still
      // holds is the part that matters — qualityGate refuses to merge over a
      // recorded FAILURE — so the residual risk is narrower and worth naming:
      // a change can merge with cases that were never executed, and the
      // artifact says exactly which, because they are recorded 'skipped'
      // rather than quietly dropped.
      if (r.cfg.name === 'verify' && !r.out.ok && !r.out.blocked && !overruled.has(r)) {
        // Only a partial THIS lap wrote. The file outlives the lap that wrote
        // it (an unblock keeps it while verify has any passing record), and a
        // session that died before its first case would otherwise be "salvaged"
        // from an earlier lap's rows — results for code it never ran against.
        const partialPath = artifactPath(iid, `${r.cfg.name}-partial.json`);
        const partial = existsSync(partialPath) && statSync(partialPath).mtimeMs >= r.startedAt
          ? readArtifact<{ results?: Array<Record<string, unknown>> }>(iid, `${r.cfg.name}-partial.json`)
          : null;
        const recorded = partial?.results ?? [];
        const recordedPasses = recorded.filter((x) => String(x.result) === 'pass').length;
        if (recorded.length && recordedPasses > 0) {
          const tc = readArtifact<{ cases?: Array<{ id: string }> }>(iid, 'testcases.json');
          const seen = new Set(recorded.map((x) => String(x.id)));
          const skipped = (tc?.cases ?? [])
            .filter((c) => !seen.has(c.id))
            .map((c) => ({
              id: c.id, result: 'skipped',
              evidence: 'session died at its turn cap before this case ran', screenshot: '',
            }));
          // QA's standing rulings hold for salvaged rows as for any other lap's.
          const results = applyStandingDecisions(
            [...recorded, ...skipped] as unknown as CaseResult[], j.verifyCaseDecisions,
          ).results;
          const summary = `Salvaged from ${r.cfg.name}-partial.json: ${recorded.length} case(s) `
            + `recorded before the session died (${r.out.error ?? 'no error text'}); `
            + `${skipped.length} never ran.`;
          r.out.data = {
            summary, blocked: null, serverStarted: true, port: port ?? 0, results, regressions: [],
          };
          r.out.ok = true;
          writeArtifact(iid, r.cfg.artifact ?? `${r.cfg.name}.json`, r.out.data);
          log.warn(`${r.cfg.name} salvaged from partial results — ${recorded.length} recorded, ${skipped.length} skipped`);
        }
      }

      // A 'pre-existing' label is verify's claim that a failure is not this
      // change's. It lets the case past the cycle and the merge gate, so it is
      // checked here, on the base branch, before failedCases() reads the
      // results — and a label the base does not confirm is a fail again. After
      // the salvage above on purpose: a salvaged partial can carry the label too.
      if (r.cfg.name === 'verify' && r.out.ok && !overruled.has(r)) {
        const res = (r.out.data?.results ?? []) as CaseResult[];
        if (res.some((x) => x.result === 'pre-existing')) {
          // A label the scope floor already refuses is not worth a session.
          const ownScope = ticketScopeIds(
            readArtifact<{ cases?: Array<{ id?: unknown; pass?: unknown }> }>(iid, 'testcases.json')?.cases ?? [],
          );
          const checkable = res.some(
            (x) => x.result === 'pre-existing' && !countsAsFailure(x) && !ownScope.has(x.id),
          );
          let check: BaseCheck | null = null;
          let unavailable: string | undefined;
          let died: Parameters<typeof verifyAfterBaseCheckDeath>[1] | undefined;
          if (checkable) {
            // Decided here, from git, rather than left to the session: a base
            // app on a database this branch migrated is not a second opinion.
            unavailable = sharedDatabaseRefusal(await branchMigrations(), cfg.branches.base) ?? undefined;
            if (unavailable) log.warn(`base-check not run — ${unavailable}`);
            else {
              const ran = await runBaseCheck();
              if (ran.kind === 'answered') check = ran.data;
              else unavailable = ran.why;
              if (ran.kind === 'died' || ran.kind === 'exhausted') died = ran;
            }
          }
          // Written fail-closed even when the check died, so no reader of
          // verify.json — the merge gate, the MR note — ever sees an unchecked label.
          const applied = applyBaseCheck(res, check, cfg.branches.base, { ownScope, unavailable });
          r.out.data = { ...r.out.data, results: applied.results };
          writeArtifact(iid, r.cfg.artifact ?? 'verify.json', r.out.data);
          if (died) {
            const stop = verifyAfterBaseCheckDeath(r.out, died);
            if (stop) {
              r.hardStop = stop;
              log.error(`verify stopped — ${stop}`);
            } else {
              log.warn(`verify recorded as infra — ${died.why}; no lap spent`);
            }
          } else {
            if (applied.confirmed.length) {
              log.ok(`base-check confirmed pre-existing on ${cfg.branches.base}: ${applied.confirmed.join(', ')}`);
            }
            if (applied.rejected.length) {
              log.warn(`base-check did not confirm ${applied.rejected.join(', ')} — scored as fail`);
            }
          }
        }
      }

      // verify-eval: verify.json must be internally honest before the run
      // carries it to the MR. Every case it reports is a real case from the
      // pinned testcases.json, and every case carries the evidence line
      // evidenceRubric() asks of it. That rubric is stated once, in
      // lib/verifyeval.ts, and the verify prompt shows the session that writes
      // the results the same text the grader scores them by. Run AFTER
      // applyBaseCheck above, so it grades the results the gate will read.
      //
      // Two findings, two resolutions. An ORPHAN id (reported but not in
      // testcases.json) is #259's TC-15: a case the plan descoped that verify
      // kept failing, blocking the merge on retired work. It cannot be re-run,
      // so it is dropped here, by the conductor, with no model lap — up to the
      // floor in reconcileOrphans(), past which the two lists disagree wholesale
      // and the whole list is KEPT and flagged, because emptying verify.json
      // leaves the merge gate nothing to fail on. A case with no evidence IS a
      // real case, so it is handed to ONE scoped re-run with the rubric as
      // feedback. Whatever still stands after that is recorded with a warning
      // and the run continues: this eval never blocks, never cycles to
      // implement, never retries a second time.
      if (r.cfg.name === 'verify' && r.out.ok && !overruled.has(r)) {
        const tcCases = readArtifact<{ cases?: Array<{ id?: unknown }> }>(iid, 'testcases.json')?.cases;
        const tcIds = Array.isArray(tcCases)
          ? new Set(tcCases.map((c) => (typeof c.id === 'string' ? c.id : '')).filter(Boolean))
          : null;
        let record = readArtifact<VerifyEvalRecord>(iid, VERIFY_EVAL_RECORD);
        const writeRound = (round: VerifyEvalRound): void => {
          record = appendVerifyEvalRound(record, iid, round);
          writeArtifact(iid, VERIFY_EVAL_RECORD, record);
        };

        let results = (r.out.data?.results ?? []) as CaseResult[];
        const { drop: dropped, drift } = reconcileOrphans(results, tcIds);
        if (dropped.length) {
          results = dropOrphans(results, tcIds);
          r.out.data = { ...r.out.data, results };
          writeArtifact(iid, r.cfg.artifact ?? 'verify.json', r.out.data);
          log.warn(`verify-eval dropped ${dropped.length} case(s) not in testcases.json: ${dropped.join(', ')}`);
        }
        if (drift) log.warn(`verify-eval kept every case on #${iid} — ${drift.detail}`);
        let issues = gradeVerify(results, tcIds);

        // Drift suspends the re-run too: when the lists disagree about which
        // cases exist, a session scoped to ids out of that list has nothing to
        // prove. The finding carries no case a re-run could act on, so round 0
        // closes it as unresolved and the run continues.
        const toRerun = drift ? [] : rerunnable(issues);
        writeRound({
          at: new Date().toISOString(), attempt: 0, droppedOrphans: dropped, issues,
          pass: issues.length === 0, unresolved: issues.length > 0 && toRerun.length === 0,
        });

        if (toRerun.length) {
          log.phase(`verify-eval re-running ${toRerun.length} case(s) reported with no evidence: ${toRerun.join(', ')}`, { iid });
          const merged = await runScopedVerifyForEval(r.cfg, toRerun, feedbackNote(issues), results);
          // Written back on every outcome, not just a merge. By the time the
          // re-run returns, the scoped session has already overwritten
          // verify.json with its own short list — phase.ts writes the artifact
          // whenever the session produced data, `ok` or not, and a session that
          // returns `{blocked: ..., results: []}` produced data. So on a merge
          // this stores the folded list, and on a re-run that blocked or died it
          // puts `results` back exactly as it stood, which is the baseline.
          // Leaving the scoped list on disk would hand the MR note an empty
          // verify section, the next lap's prompt no cases, and a resumed run's
          // qualityGate a list whose real failures are gone.
          if (merged) results = dropOrphans(merged, tcIds);
          r.out.data = { ...r.out.data, results };
          writeArtifact(iid, r.cfg.artifact ?? 'verify.json', r.out.data);
          issues = gradeVerify(results, tcIds);
          const unresolved = issues.length > 0;
          writeRound({ at: new Date().toISOString(), attempt: 1, droppedOrphans: [], issues, pass: !unresolved, unresolved });
          if (unresolved) {
            log.warn(`verify-eval unresolved after ${MAX_VERIFY_EVAL_RETRIES} scoped re-run — continuing to the next `
              + `phase for #${iid}: ${issues.map((i) => i.detail).join('; ')}`);
          }
        }
      }

      // The same bargain for the phase that WRITES the list rather than executing
      // it. testcases is onFail 'abort', so a session that dies at its cap does
      // not cost a lap — it costs the whole run, and every turn it spent reading
      // is thrown away because reading leaves no artifact. Its prompt therefore
      // rewrites testcases-partial.json every few cases, and a list that got far
      // enough to be worth reviewing is better than a blocked run: in review mode
      // the QA gate shows this list to a person who can reject it or append the
      // cases it is missing, and the summary says outright that it is partial.
      // Below the floor there is nothing to review and blocking is the honest
      // answer, which is why this salvages a short list rather than any list.
      if (r.cfg.name === 'testcases' && !r.out.ok && !r.out.blocked) {
        const MIN_SALVAGEABLE_CASES = 5;
        const partial = readArtifact<{
          module?: string; lv?: string; cases?: Array<Record<string, unknown>>;
        }>(iid, 'testcases-partial.json');
        const cases = partial?.cases ?? [];
        if (cases.length >= MIN_SALVAGEABLE_CASES) {
          const module = String(
            partial?.module || readArtifact<{ module?: string }>(iid, 'research.json')?.module || '',
          );
          const summary = `Salvaged from testcases-partial.json: ${cases.length} case(s) written `
            + `before the session died (${r.out.error ?? 'no error text'}). The list is PARTIAL — `
            + 'the brainstorm passes were not all run, so treat a gap as unwritten, not as clean.';
          r.out.data = {
            summary,
            blocked: null,
            module,
            lv: String(partial?.lv || 'LV_TBD'),
            cases,
            // Deliberately empty: passesEmpty means "this pass ran and found
            // nothing", and a dead session cannot assert that about any pass.
            passesEmpty: [],
          };
          r.out.ok = true;
          writeArtifact(iid, r.cfg.artifact ?? 'testcases.json', r.out.data);
          log.warn(`testcases salvaged from partial results — ${cases.length} case(s) recorded`);
        }
      }

      // The list posted for QA holds UI cases only (src/conductor/uicases.ts). A
      // case made of a test run, a linter or a build is taken out here, in
      // code, before the list is published or put to the gate — and named in
      // `leftOut`, so the person approving sees what is not there and `review`
      // inherits it. After the salvage above, so a salvaged list is held to it too.
      if (r.cfg.name === 'testcases' && r.out.ok && Array.isArray(r.out.data?.cases)) {
        const split = splitUiCases(r.out.data.cases as TestCase[]);
        if (split.leftOut.length) {
          const said = Array.isArray(r.out.data.leftOut) ? (r.out.data.leftOut as unknown[]).map(String) : [];
          r.out.data = { ...r.out.data, cases: split.ui, leftOut: [...said, ...split.leftOut.map(leftOutLine)] };
          writeArtifact(iid, r.cfg.artifact ?? 'testcases.json', r.out.data);
          log.warn(`testcases: left ${split.leftOut.length} code-level case(s) out of the QA list — `
            + `${split.leftOut.map((x) => `${x.id} (${x.tool})`).join(', ')}`);
          logEvent('testcases_code_level_left_out', {
            ids: split.leftOut.map((x) => x.id), tools: split.leftOut.map((x) => x.tool), kept: split.ui.length,
          }, { runId, phase: 'testcases' });
        }
      }

      // The same bargain again for review, a phase whose 30-minute kill returns
      // no verdict at all. A review that dies returns nothing, the death is
      // infra so no lap is spent, and the conductor re-attempts the identical
      // fan-out until MAX_INFRA_ATTEMPTS is gone and the run blocks — two of
      // those are on this machine's ledger, neither produced a finding. Its
      // prompt now rewrites review-partial.json as each agent lands, so what
      // the session had already established survives it; salvagedReview()
      // decides what that is worth.
      //
      // The mtime guard is the same hazard verify's salvage names above: a
      // partial from an EARLIER lap is still on disk when the cleanup did not
      // run, and reading it as this session's would hand back findings this lap
      // never made. Written before this session started means it is not this
      // session's.
      if (r.cfg.name === 'review' && !r.out.ok && !r.out.blocked) {
        const path = artifactPath(iid, 'review-partial.json');
        const fresh = existsSync(path) && statSync(path).mtimeMs >= r.startedAt;
        const partial = fresh
          ? readArtifact<{ findings?: unknown }>(iid, 'review-partial.json')
          : null;
        const salvaged = salvagedReview(partial?.findings ?? [], r.out.error ?? null);
        if (salvaged) {
          r.out.data = salvaged;
          r.out.ok = true;
          writeArtifact(iid, r.cfg.artifact ?? 'findings.json', salvaged);
          log.warn(`review salvaged from partial findings — ${salvaged.findings.length} recorded`);
        }
      }
    }

    // Reconciled strictly in phase order, whatever order they finished in:
    // every result is recorded and every success populates prior[] before any
    // of them is allowed to move the index. The first result whose outcome
    // changes the control flow wins; the others still land in the journal.
    // The claiming PHASE travels with the control decision, not just its
    // reason string: remediation is told which phase to diagnose, and reading
    // that back out of a reason built for a human would be guesswork.
    //
    // KNOWN GAP, deliberately not fixed here: "first wins" is positional, and
    // the position is phase order. In a group, an earlier member failing
    // ordinarily out-claims a later member that hit an account gate — the run
    // then retries the earlier phase straight back into the same gate. It takes
    // BOTH members failing on the same pass to reach, so nothing does it today,
    // and the fix is a precedence rule over every control kind (a stop nothing
    // can retry past should outrank a retry) rather than anything about account
    // gates. That belongs in its own change, with its own tests.
    const flow: Array<{ control: Control; from: string }> = [];
    const claim = (c: Control, from: string): void => {
      if (c.kind !== 'advance' && flow.length === 0) flow.push({ control: c, from });
    };

    for (const r of results) {
      // Verdicts the phase itself reported are read BEFORE its record is
      // written, so a case list that failed is a failed phase rather than a
      // successful one whose artifact happens to say otherwise.
      const caseFail = r.out.ok ? failedCases(r.cfg.name, r.out.data) : null;
      // Same shape, different artifact: `design` reports its own success and
      // nothing else reads its screens back off disk, so a session that says it
      // drew five screens and rendered none arms a gate over an empty comment.
      const deliverableFail = r.out.ok && r.cfg.name === 'design'
        ? designDeliverableRefusal(iid, r.out.data as Record<string, unknown> | null)
        : null;
      // And again for `ui-evidence`, whose empty arrays satisfy its schema and
      // publish as nothing. warn-on-fail, so this names a hollow pack without
      // holding the MR behind it.
      const evidenceFail = r.out.ok && r.cfg.name === 'ui-evidence'
        ? uiEvidenceRefusal(r.out.data as Record<string, unknown> | null)
        : null;
      const phaseOk = r.out.ok && caseFail === null && deliverableFail === null
        && evidenceFail === null;
      const accountAction = phaseOk ? undefined : r.out.accountAction;

      recordPhase(iid, {
        phase: r.cfg.name,
        lap: r.lap,
        status: phaseOk ? 'ok' : statusForFailure(r.cfg, r.out.infra),
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        model: modelFor(r.cfg),
        turns: r.out.turns,
        weighted: r.out.weighted,
        sessionId: r.out.sessionId,
        // The notice ahead of r.out.error, which for an account-gate exit is
        // the SDK's bare "Claude Code process exited with code 1" — a string
        // that says nothing and reads like a wedged spawn. The record's status
        // is still 'infra' (there is no account-gate member on PhaseRecord, and
        // adding one means touching infraAttemptsOf, the dashboard and unblock
        // for no decision any of them make differently), so this text is the
        // only thing in the journal that tells the two apart.
        error: accountAction ?? r.out.error ?? r.out.blocked
          ?? caseFail ?? deliverableFail ?? evidenceFail ?? undefined,
      });
      j = readJournal(iid) ?? j;

      // Ahead of the rate-limit park below, and ahead of the infra re-attempt
      // in afterFailure: a park is recoverable by waiting and an account gate
      // never is, so whichever of the two is real, stopping on the gate is the
      // answer that does not cost a run.
      //
      // Honestly: the two flags cannot both be set today. `rateLimited` needs a
      // mid-stream frame naming a limit, and a CLI that hard-exits on an
      // account notice emits no frames at all — the stderr text is never fed to
      // the limit detector either, so it cannot cross-trigger. What makes the
      // order matter is the check above it, which now runs on every failure
      // path instead of only on a session that produced nothing. A phase that
      // streamed, hit a limit frame, and had a gate notice in its stderr is now
      // expressible, and without this it would park on the recoverable one.
      if (accountAction) {
        prior[r.cfg.name] = null;
        logEvent('account_action', {
          phase: r.cfg.name, lap: r.lap, notice: accountAction,
        }, { runId, phase: r.cfg.name });
        claim({
          kind: 'stop',
          status: 'blocked',
          reason: `${r.cfg.name}: ${accountActionReason(accountAction, iid)}`,
          // Nothing on this machine can accept a notice on the account's
          // behalf, so offering the stop to remediation only spends a heavy
          // session establishing that.
          noRemediation: true,
        }, r.cfg.name);
        continue;
      }

      if (r.out.rateLimited) {
        prior[r.cfg.name] = null;
        claim({
          kind: 'stop',
          status: 'blocked',
          reason: 'subscription usage limit — parked until the window resets',
          // The limit is the account's, and the remediate session would hit it
          // on its first turn. Offering it the stop only records a second,
          // misleading remediation against a block that clears on its own.
          noRemediation: true,
        }, r.cfg.name);
        continue;
      }

      if (!phaseOk) {
        prior[r.cfg.name] = null;
        if (r.hardStop) {
          claim({ kind: 'stop', status: 'blocked', reason: `${r.cfg.name}: ${r.hardStop}` }, r.cfg.name);
        } else if (r.out.blocked && (r.cfg.onFail === 'retry' || r.cfg.onFail === 'cycle')) {
          // The schema's contract for `blocked` is "no retry would help" — a
          // missing input, an environment that is down, a decision only a human
          // can make. Feeding that into retry/cycle spends laps re-proving what
          // the session already established; skip/warn phases still degrade
          // gracefully through afterFailure.
          claim({ kind: 'stop', status: 'blocked', reason: `${r.cfg.name}: ${r.out.blocked}` }, r.cfg.name);
        } else if (
          r.cfg.name === 'review' && caseFail
          && failedLapsOf(iid, 'review', lapWindowFor('review')) >= (r.cfg.maxLaps ?? 2)
        ) {
          // Review's laps through implement are spent and it still asks for
          // changes. Blocking here would stop the run before the MR exists, so
          // a person would have nothing to review. Carry on instead: the MR
          // opens with the findings listed, and qualityGate refuses the merge
          // on the same verdict, read from findings.json.
          log.warn('review still requests changes after its laps — continuing to the MR; merge will refuse', {
            why: caseFail.slice(0, 160),
          });
          // Re-recorded 'warned' so a resume reads review as settled rather
          // than re-running it, and the verdict stays in prior for qualityGate.
          recordPhase(iid, {
            phase: 'review', lap: r.lap, status: 'warned',
            startedAt: r.startedAt, endedAt: r.endedAt, model: modelFor(r.cfg),
            turns: r.out.turns, weighted: r.out.weighted, sessionId: r.out.sessionId,
            error: `${caseFail} — still outstanding after its laps through ${r.cfg.cycleTo}; the merge will refuse`,
          });
          j = readJournal(iid) ?? j;
          prior[r.cfg.name] = r.out.data;
        } else if (
          r.cfg.name === 'verify' && caseFail
          && failedLapsOf(iid, 'verify', lapWindowFor('verify')) >= (r.cfg.maxLaps ?? 2)
        ) {
          // Verify spent its full lap budget and still records failing cases.
          // Where afterFailure would block, ask QA what each one means instead.
          // prior.verify is set by the gate when it resolves and nulled otherwise,
          // so it is not touched again here.
          const gated = await settleVerifyAtGate(r);
          if (gated) claim(gated, r.cfg.name);
        } else {
          claim(
            afterFailure(
              r.cfg, r.index,
              caseFail ?? deliverableFail ?? r.out.blocked ?? r.out.error ?? 'phase failed',
              // A recorded case failure is a verdict about the work, never an
              // infra death: the session ran to completion and said so.
              (caseFail || deliverableFail) ? false : r.out.infra,
            ),
            r.cfg.name,
          );
        }
        continue;
      }

      prior[r.cfg.name] = r.out.data;
      // Research reproduced (or failed to reproduce) the reported bug on the
      // unfixed base branch. A complete not-reproduced verdict is acted on by
      // the Not a Bug gate at the top of the loop, which a person resolves; all
      // that is left here is saying why an incomplete one did not arm it, and
      // posting a complete reproduced verdict on the ticket before the fix is
      // planned (declareReproduced checks the same bar and logs what it skips).
      if (r.cfg.name === 'research' && bugReproductionEnabled()) {
        const decision = notABugDecision(r.out.data);
        if (!decision.stop && decision.note) log.warn(`research: ${decision.note}`);
        const repro = reproductionOf(r.out.data);
        // The verdict has to reach the database or it is unmeasurable: it lives
        // in research.json on disk, so "how often does reproduction stop, and on
        // what" is a question nobody can ask. `blocker` is the whole point of the
        // row — skills/bug-reproduction/refs/why-it-did-not-reproduce.md retires
        // an entry that no blocker ever matches, and that rule needs something to
        // count.
        if (repro) {
          logEvent('reproduction', {
            iid, kind: repro.kind, verdict: repro.verdict, blocker: repro.blocker,
            steps: repro.steps.length,
            shots: shotsIn(repro.evidence),
          }, { runId, phase: 'research' });
        }
        if (repro?.verdict === 'reproduced') await declareReproduced(iid, repro);
      }
      if (r.cfg.name === 'implement' && activeRound(j.mrFeedback)?.status === 'fixing') {
        const addressed = addressedFeedbackOf(r.out.data);
        if (addressed.length) {
          j = updateJournal(iid, { mrFeedback: recordAddressed(j.mrFeedback!, addressed) }) ?? j;
        }
      }
      if (isMilestone(r.cfg)) await thread(j.slackTs ?? null, milestoneText(r.cfg, r.out.data, iid));
    }

    await updateCard(j.slackTs ?? '', cardState(j));

    // Publish whatever is now ready. Reconciling here rather than inside a
    // phase means the plan reaches the ticket while it is still cheap to argue
    // with, and evidence reaches the MR as it is produced rather than in one
    // dump at the end of the run.
    await publishPending({ iid, runId, journal: j });
    j = readJournal(iid) ?? j;

    if (opts.signal?.aborted) {
      return finish(j, 'aborted', 'the conductor asked this run to stop');
    }

    const claimed = flow[0];
    const control = claimed?.control;
    if (control?.kind === 'stop') {
      const resumeAt = await resumeAfterRemediation(control, claimed!.from);
      if (resumeAt === null) return finish(j, control.status, stopReason(control));
      i = resumeAt;
      continue;
    }
    i = nextIndex(control ?? { kind: 'advance' }, i, members[members.length - 1]!, list, forced);
  }

  return finish(j, 'done');

  // ------------------------------------------------------------- run helpers

  /**
   * Stop the run on a zone verdict that did not pass. One place, so the map
   * check at the top of the run and the checkpoints log, count and word a stop
   * the same way.
   */
  function stopForZone(zone: ZoneVerdict): Promise<RunOutcome> {
    log.warn('zone guard stopped the run', { iid, violations: zone.violations, unreadable: zone.unreadable });
    logEvent('zone_guard_stop', {
      iid, files: zone.violations.length, unreadable: zone.unreadable !== null,
      zones: [...new Set(zone.violations.map((v) => v.zone))],
    }, { runId: j.runId });
    return finish(j, 'blocked', zoneBlockReason(zone));
  }

  /**
   * Say, once per run, that a gate the every-run posture would have asked a
   * person to clear is not asked on this ticket. A gate that does not fire is
   * silent, and a plan note followed by no approval ask reads like a gate
   * that forgot to post; the event is what a report can count. Latched on the
   * journal the way `published` is, not in a Set: a parked run re-enters
   * runTicket every tick, and a lift said once per pass wrote one event per
   * tick for as long as the park lasted.
   */
  function announceLift(gate: LiftedGate, trigger: GateTrigger): void {
    const said = j.liftedGates ?? [];
    if (!trigger.lifted || said.includes(gate)) return;
    j = updateJournal(iid, { liftedGates: [...said, gate] }) ?? j;
    log.info(`${gate} gate lifted on #${iid}: every file this run declares and commits is in a green area`);
    logEvent('zone_gate_lifted', { iid, gate }, { runId: j.runId });
  }

  /**
   * phaseSettled, not phaseSucceeded: 'skipped' is a settled decision.
   *
   * A phase configured `onFail: 'skip'` that fails is recorded 'skipped' by
   * statusForFailure(), and KEPT_STATUSES already calls that "a decision the run
   * already made rather than a failure to retry". Asking phaseSucceeded() here
   * contradicted that — it reports only 'ok'/'warned', so a skipped phase read as
   * still-owed and ran again on the next pass through the list.
   *
   * A cycle can still force it: `forced` short-circuits ahead of the check.
   */
  function shouldSkip(p: PhaseConfig): boolean {
    if (forced.has(p.name)) return false;
    // The thread loop's own answer, when it has one: an earlier clean lap says
    // nothing about threads opened since, so the phase records cannot be asked.
    // A run whose review finished under the old loop has no ledger, and is not
    // re-reviewed uninvited — only when something forces `review` again.
    if (p.name === 'review' && reviewThreads()) {
      const ledger = readReviewLedger(iid);
      if (ledger) return reviewSettled(ledger, worktree ? revParse(worktree, 'HEAD') : null);
    }
    if (overtakenByFixer(p)) return false;
    return phaseSettled(iid, p.name);
  }

  /**
   * Whether a phase after `review` passed BEFORE the review's fixer last
   * changed the branch, and so checked code that has since moved.
   *
   * Asked on every pass, from the ledger's record of that commit — not only in
   * the pass that ran the fixer. That pass also puts these phases in `forced`,
   * but `forced` lives in memory: a conductor restart, a pause, a usage limit
   * or a verify that blocked between the fix and the re-run would otherwise
   * leave yesterday's passing record standing, and the run would walk to merge
   * on a verify that never saw the fixer's commits. It is also what lets a
   * forced verify that FAILED be acted on after a stop: an earlier passing
   * record no longer hides it from the recorded-verdict check below.
   */
  function overtakenByFixer(p: PhaseConfig): boolean {
    if (p.onDemand || CODE_PHASES[p.name] || p.name === 'testcases') return false;
    const reviewAt = list.findIndex((q) => q.name === 'review');
    if (reviewAt === -1 || list.findIndex((q) => q.name === p.name) <= reviewAt) return false;
    const fixedAt = readReviewLedger(iid)?.fixedAt;
    return fixedAt !== undefined && phasesStaleSince([p.name], (readJournal(iid) ?? j).phases, fixedAt).length > 0;
  }

  /**
   * Whether this run's code review is the reviewer/fixer loop on the merge
   * request (src/review) rather than the old cycle through `implement`. It
   * needs a merge request to post on, which `mr-open` supplies on the targets
   * that carry it; without one, review falls back to the old loop for this pass.
   */
  function reviewThreads(): boolean {
    return reviewThreadsEnabled() && typeof j.mrIid === 'number' && Boolean(worktree);
  }

  /**
   * The app for this run, started in the background as soon as there is a
   * worktree to start it in.
   *
   * Called once per run — including on a resume, where the worktree arrives from
   * the journal and is never re-leased, which is why the guard is a flag and not
   * `!worktree`. Nothing waits on it: `scripts/app.cjs` holds a per-worktree lock,
   * so the first phase that calls `ensure` itself is handed the finished instance
   * or joins the bring-up already in flight.
   *
   * A port that cannot be leased is NOT a failure here. It only means this run
   * does not get its head start; the later `needsPort` lease reports the empty
   * pool exactly as it always did, and that message is the one worth keeping.
   */
  function bringUpApp(): void {
    if (appStarting || !worktree) return;
    const leased = port ?? leasePortFor(runId, preferredPort);
    if (leased === null) {
      log.info(`#${iid} — no free port to warm the app on; verify will lease one when it runs`);
      return;
    }
    if (port !== leased) {
      port = leased;
      j = updateJournal(iid, { port }) ?? j;
      updateRun(runId, { port });
    }
    appStarting = true;
    startRunApp({ iid, runId, worktree, port: leased });
  }

  /**
   * Leases, taken at the last possible moment — with one deliberate exception.
   *
   * The worktree comes with the first phase that needs a checkout. The PORT used
   * to come with the first phase that actually runs a server, because holding one
   * of three across research, plan and implement was hours of a scarce resource
   * for phases that never bound a socket. It is now taken WITH the worktree, and
   * the resource it buys is worth more than the one it spends: the dev server
   * compiles through those same hours instead of inside `verify`'s clock, where a
   * model was paying for it out of a turn budget. The pool is still the fleet's
   * real concurrency limit — this just means one run holds one port for its whole
   * life, which is what "one app per run" costs.
   */
  function ensureLeases(p: PhaseConfig): string | null {
    if (p.cwd === 'worktree' && !worktree) {
      try {
        const lease = leaseWorktree(runId, branch, worktreeName(iid, runId), { withPort: false });
        worktree = lease.worktree;
        j = updateJournal(iid, { worktree, branch: lease.branch, baseSha: lease.baseSha }) ?? j;
        updateRun(runId, { worktree, branch: lease.branch });
      } catch (err) {
        return `worktree: ${(err as Error).message}`;
      }
    }
    if (p.cwd === 'worktree') bringUpApp();
    if (p.needsPort && !port) {
      const leased = leasePortFor(runId, preferredPort);
      if (leased === null) {
        return `port: every port in PORT_POOL (${portPool().join(', ')}) is leased — ` +
          'the fleet is at its real capacity, whatever the concurrency setting says';
      }
      port = leased;
      j = updateJournal(iid, { port }) ?? j;
      updateRun(runId, { port });
    }
    return null;
  }

  async function runOne(p: PhaseConfig, index: number, extra: Partial<PromptCtx> = {}): Promise<PhaseResult> {
    forced.delete(p.name);
    const lap = lapsOf(iid, p.name);
    const startedAt = Date.now();
    // The worktree is handed only to phases whose cwd is the worktree. A
    // conductor-cwd phase that received it would carry ONESHOT_WORKTREE into
    // its environment, and git-guard's no-mutations-without-a-lease rule keys
    // on that variable's ABSENCE — passing it everywhere would disarm the rule
    // for exactly the phases it exists to confine.
    const wt = p.cwd === 'worktree' ? worktree : undefined;
    const ctx: PromptCtx = { ticket, runId, lap, branch, worktree: wt, port, prior, journal: j, ...extra };

    // Hand `design` its palette rather than making it go and distil one. The
    // phase budgets ~10 of its 115 turns for this (config/phases.json), and the
    // work is a deterministic read of three frontend files. Best-effort by
    // construction: the skill still knows how to read them itself, and
    // tokens.css names anything the extractor could not resolve.
    if (p.name === 'design' && wt) {
      const tokens = writeDesignTokens(iid, wt);
      if (!tokens) log.warn(`design     could not generate tokens.css for #${iid} — the phase reads the theme itself`);
      else if (tokens.sources.length === 0) log.warn(`design     tokens.css for #${iid} read no theme file — the worktree has none of them, so it is empty`);
      else log.ok(`design     tokens.css generated for #${iid} from ${tokens.sources.length} theme file(s)`);
    }

    // The ledger row is opened before the phase and closed after it, so an
    // external watchdog can see a phase that has been 'running' for longer than
    // its own timeout should allow — the one signal a wedged SDK spawn gives.
    const rowId = phaseStart(runId, p.name, lap, modelFor(p));
    const out = await runPhase({
      iid, runId, lap, cfg: p,
      prompt: promptFor(p, ctx),
      systemPrompt: systemPromptFor(p, ctx),
      worktree: wt, port, branch,
      signal: opts.signal,
    });
    phaseEnd(rowId, out.ok ? 'ok' : statusForFailure(p, out.infra), {
      turns: out.turns,
      weighted: out.weighted,
      sessionId: out.sessionId,
      detail: out.error ?? out.blocked ?? undefined,
    });

    return { cfg: p, index, lap, startedAt, endedAt: Date.now(), rowId, out };
  }

  async function runCodePhase(p: PhaseConfig, index: number): Promise<Control> {
    // Taken before the merge rather than after it: the window this protects
    // opens the moment anything of this run's lands on the base branch. The wait
    // can be long — the holder keeps the window through its own QA — so a run
    // told to stop while queued stops there rather than being dragged through a
    // merge it no longer has any reason to perform.
    if (p.name === 'merge'
      && !await acquirePromotion({ runId, iid, conductor: owner }, { signal: opts.signal })) {
      return {
        kind: 'stop', status: 'aborted',
        reason: 'stopped while waiting for the promotion window',
      };
    }

    const lap = lapsOf(iid, p.name);
    const startedAt = Date.now();
    await updateCard(j.slackTs ?? '', cardState(j, [p.name]));
    updateRun(runId, { phase: p.name, status: 'running', owner_seen_at: Date.now() });

    const rowId = phaseStart(runId, p.name, lap, 'code');
    const done = await CODE_PHASES[p.name]!({ iid, runId, journal: j, prior });
    const status = codePhaseStatus(p, done);
    phaseEnd(rowId, status, { detail: done.error });

    // A code phase hands off exactly like a session one: through an artifact on
    // disk, so a resumed run reads the same thing the live one did.
    if (done.data) {
      writeArtifact(iid, p.artifact ?? `${p.name}.json`, done.data);
      prior[p.name] = done.data;
    } else {
      prior[p.name] = readArtifact(iid, p.artifact ?? `${p.name}.json`);
    }

    recordPhase(iid, {
      phase: p.name,
      lap,
      status,
      startedAt,
      endedAt: Date.now(),
      error: done.error,
    });
    j = readJournal(iid) ?? j;
    await updateCard(j.slackTs ?? '', cardState(j));

    // The MR is created by the phase before merge, so this is the first pass
    // where anything targeted at the MR can actually land.
    await publishPending({ iid, runId, journal: j });
    j = readJournal(iid) ?? j;

    if (done.ok) {
      if (isMilestone(p)) await thread(j.slackTs ?? null, milestoneText(p, prior[p.name] ?? null, iid));
      return { kind: 'advance' };
    }
    if (done.feedback) {
      // Nothing of this run has landed on the base branch — the MR is still
      // opened — so holding the promotion window through triage and a possibly
      // hours-long implement→verify→mr lap only starves every other run on the
      // machine for no reason. The next merge entry re-acquires in queue order.
      releasePromotion(runId);
      return feedbackRound(index, done.feedback);
    }
    // A parked code phase (currently only the Review label's merge-readiness
    // check) bypasses the phase's own onFail policy entirely — 'merge' is
    // configured 'blocked', which is right for a genuine merge failure and
    // wrong for "waiting on an approval/pipeline", which is neither an error
    // nor something remediation should touch.
    if (done.park) {
      return { kind: 'stop', status: 'parked', reason: done.error ?? `${p.name}: parked` };
    }
    return afterFailure(p, index, done.error ?? 'phase failed');
  }

  /**
   * What a failed phase means for the index: an infra re-attempt if the phase
   * died rather than judged, and otherwise the onFail policy and nothing else.
   */
  function afterFailure(p: PhaseConfig, index: number, why: string, infra = false): Control {
    // A pause is a freeze, not a failure. No label swap, no alert, no lap
    // spent: the run stops where it stands and the same journal resumes it.
    if (existsSync(PAUSE)) {
      return { kind: 'stop', status: 'aborted', reason: 'paused mid-phase — resumes when unpaused' };
    }

    // An infra death gets re-attempted AS IT WAS, ahead of the onFail policy.
    // The policy answers "the work came back wrong, now what" — cycle to
    // implement, block, abort — and none of those answers fit a phase that was
    // cancelled or killed before it could produce any work to be wrong about.
    //
    // Past the cap the run BLOCKS. It used to fall through to the onFail
    // policy, which was worse than stopping: failedLapsOf() does not count
    // infra records, so a phase that kept hanging never used up maxLaps or
    // maxRetries, and every further death cycled back to implement — a lap
    // that cannot fix a dead connection — forever. Seen live: four verify
    // hangs, 12h, and implement re-run with nothing to change.
    if (infra && p.onFail !== 'skip' && p.onFail !== 'warn') {
      const spent = infraAttemptsOf(iid, p.name);
      if (spent <= MAX_INFRA_ATTEMPTS) {
        log.warn(`${p.name} died of infrastructure — re-attempting, no lap spent`, {
          attempt: spent, of: MAX_INFRA_ATTEMPTS, why: why.slice(0, 120),
        });
        return { kind: 'retry', at: index };
      }
      log.warn(`${p.name} died of infrastructure ${spent} times in a row — stopping the run`, {
        why: why.slice(0, 120),
      });
      return {
        kind: 'stop', status: 'blocked',
        reason: `${p.name}: ${why} — died of infrastructure ${spent} times in a row. A code change `
          + 'cannot fix that, so the run stops here instead of cycling: check the network, disk '
          + 'and quota, then unblock it',
      };
    }

    if (p.onFail === 'skip' || p.onFail === 'warn') {
      log.warn(`${p.name} failed but is non-fatal — continuing`, { why: why.slice(0, 120) });
      return { kind: 'advance' };
    }

    // Inside an MR review round's fix lap the retry and cycle budgets start
    // over: a review that failed twice before the MR opened has not spent the
    // budget for revising a reviewer's requested change. Same for verify after
    // a `confirmed` verdict — `lapWindowFor` is the one place both that and the
    // gate-entry test read the window from, so they cannot disagree about when
    // the budget began.
    const failed = failedLapsOf(iid, p.name, lapWindowFor(p.name));

    if (p.onFail === 'retry') {
      const budget = p.maxRetries ?? 1;
      if (failed <= budget) {
        log.warn(`${p.name} failed — retrying`, { attempt: failed + 1, of: budget + 1 });
        return { kind: 'retry', at: index };
      }
      return {
        kind: 'stop', status: 'blocked',
        reason: `${p.name}: ${why} — gave up after ${failed} attempts`,
      };
    }

    if (p.onFail === 'cycle') {
      const jumpTo = list.findIndex((q) => q.name === p.cycleTo);
      if (jumpTo === -1) {
        return {
          kind: 'stop', status: 'blocked',
          reason: `${p.name}: ${why} — and cycleTo '${p.cycleTo}' is not in the phase list`,
        };
      }
      if (failed < (p.maxLaps ?? 2)) {
        return { kind: 'cycle', jumpTo, windowEnd: index };
      }
      return {
        kind: 'stop', status: 'blocked',
        reason: `${p.name}: ${why} — still outstanding after ${failed} laps through ${p.cycleTo}`,
      };
    }

    return { kind: 'stop', status: 'blocked', reason: `${p.name}: ${why}` };
  }

  function lapWindowFor(phase: string): number {
    return lapWindow(j, phase);
  }

  /**
   * Run the code review as threads on the merge request, from wherever it
   * stands, and say what the run does next — null to carry on past review.
   *
   * The loop itself is src/review/loop.ts and knows nothing of this file; what
   * is supplied here is the real world around it: the two sessions (through
   * runOne, so each gets the tool policy, hooks, transcript and budget of any
   * phase), git, GitLab, and the journal. Each session is recorded like any
   * phase, so the card and the ledger show a `review` and a `review-fix` lap
   * for every one that ran.
   */
  async function driveReviewLoop(p: PhaseConfig, index: number): Promise<Control | null> {
    const mrIid = j.mrIid!;
    const wt = worktree!;
    const cfgFix = list.find((q) => q.name === 'review-fix');
    if (!cfgFix || !isImplemented(cfgFix.name) || !schemaFor(cfgFix.name)) {
      return {
        kind: 'stop', status: 'blocked', noRemediation: true,
        reason: 'review: the review-fix phase is missing from config/phases.json — add it back, or set '
          + 'ONESHOT_REVIEW_THREADS=0 to review through implement as before',
      };
    }
    // No lease is taken here. A parked review is re-entered on every tick only
    // to read the merge request, and ensureLeases brings the app up: taken at
    // entry it leased a port and started a dev server once a minute, for a pass
    // that re-parks and releases the lease. Each session takes its own, below.
    /** A stop only the session's own result can call for: a usage limit, an account notice, a `blocked`. */
    let halt: Control | null = null;

    const session = async <T>(cfgS: PhaseConfig, extra: Partial<PromptCtx>): Promise<Session<T>> => {
      const quota = checkQuota(runId, cfgS.name, lapsOf(iid, cfgS.name));
      // `infra: true` for both refusals: no session ran, so neither is a lap the
      // loop should count against a thread. What the run does is `halt`.
      if (!quota.allowed) {
        halt = { kind: 'stop', status: 'blocked', reason: `quota: ${quota.reason}` };
        return { ok: false, why: `quota: ${quota.reason}`, infra: true };
      }
      const leaseError = ensureLeases(cfgS);
      if (leaseError) {
        halt = { kind: 'stop', status: 'blocked', reason: leaseError };
        return { ok: false, why: leaseError, infra: true };
      }
      await updateCard(j.slackTs ?? '', cardState(j, [cfgS.name]));
      updateRun(runId, { phase: cfgS.name, status: 'running', owner_seen_at: Date.now() });
      const r = await runOne(cfgS, index, extra);

      /** What a first review that is NOT the review still found: posted as threads, with the review still owed. */
      let partial: ReviewerOutput | null = null;
      const firstReview = cfgS.name === 'review' && !extra.review?.recheck;

      // A dead first review keeps what it wrote to review-partial.json if that
      // holds a blocker or a major — as its findings, not as the review. The old
      // loop could accept the partial as the lap, because its next lap read the
      // whole change again; here every later lap is a re-check held to what the
      // fixer changed, so the part the dead session never reached would never be
      // read. A first review only: a re-check's rulings are not in that file.
      if (firstReview && !r.out.ok && !r.out.blocked) {
        const path = artifactPath(iid, 'review-partial.json');
        const fresh = existsSync(path) && statSync(path).mtimeMs >= r.startedAt;
        const onDisk = fresh ? readArtifact<{ findings?: unknown }>(iid, 'review-partial.json') : null;
        const salvaged = salvagedReview(onDisk?.findings ?? [], r.out.error ?? null);
        if (salvaged) {
          partial = salvaged;
          r.out.error = `${r.out.error ?? 'the session died'} — the ${salvaged.findings.length} finding(s) it had `
            + 'recorded are kept as threads; the review itself is still owed';
          log.warn(`review died with ${salvaged.findings.length} finding(s) on record — kept, and the review is re-attempted`);
        }
      }

      // A first review that says of ITSELF that it did not cover the change
      // (reviewIsIncomplete) is not the review either, however well-formed its
      // answer: its findings are kept, the lap is recorded as failed, and the
      // next attempt is told what this one left out.
      if (firstReview && r.out.ok && r.out.data !== null && reviewIsIncomplete(r.out.data as ReviewerOutput, {
        openBlocking: (extra.review?.threads ?? []).some((t) => !t.resolved && isBlocking(t.severity)),
      })) {
        // What it left out, in its own list when it gave one; else its summary.
        const listed = notReviewed(r.out.data as ReviewerOutput).join('; ');
        const said = (listed || String((r.out.data as ReviewerOutput).summary ?? '').replace(/\s+/g, ' ').trim()).slice(0, 600);
        partial = r.out.data as ReviewerOutput;
        r.out.ok = false;
        r.out.error = `${INCOMPLETE_REVIEW}${said ? `: ${said}` : ''}`;
        log.warn(`review lap${r.lap} is incomplete by its own account — not accepted as the review`, { said });
      }

      const usable = r.out.ok && r.out.data !== null;
      recordPhase(iid, {
        phase: cfgS.name, lap: r.lap,
        status: usable ? 'ok' : statusForFailure(cfgS, r.out.infra),
        startedAt: r.startedAt, endedAt: r.endedAt, model: modelFor(cfgS),
        turns: r.out.turns, weighted: r.out.weighted, sessionId: r.out.sessionId,
        error: usable ? undefined : (r.out.accountAction ?? r.out.error ?? r.out.blocked ?? undefined),
      });
      j = readJournal(iid) ?? j;
      if (usable) return { ok: true, lap: r.lap, data: r.out.data as T };

      if (r.out.accountAction) {
        logEvent('account_action', { phase: cfgS.name, lap: r.lap, notice: r.out.accountAction }, { runId, phase: cfgS.name });
        halt = {
          kind: 'stop', status: 'blocked', noRemediation: true,
          reason: `${cfgS.name}: ${accountActionReason(r.out.accountAction, iid)}`,
        };
      } else if (r.out.rateLimited) {
        halt = {
          kind: 'stop', status: 'blocked', noRemediation: true,
          reason: 'subscription usage limit — parked until the window resets',
        };
      } else if (r.out.blocked) {
        halt = { kind: 'stop', status: 'blocked', reason: `${cfgS.name}: ${r.out.blocked}` };
      }
      return {
        ok: false, why: r.out.error ?? r.out.blocked ?? 'the session returned no answer', infra: Boolean(r.out.infra),
        ...(partial ? { partial: partial as T, lap: r.lap } : {}),
      };
    };

    /**
     * What the last reviewer lap said it left out, when that lap was rejected
     * for it. A retry is otherwise handed the identical prompt and budget that
     * produced the half-review, and fails the same way three times.
     */
    const lastAttempt = (): string | undefined => {
      const last = [...(readJournal(iid) ?? j).phases].reverse().find((rec) => rec.phase === p.name);
      return last?.status === 'failed' && last.error?.startsWith(INCOMPLETE_REVIEW)
        ? last.error.slice(INCOMPLETE_REVIEW.length).replace(/^:\s*/, '') || 'part of the change (it did not say which)'
        : undefined;
    };
    /** Files the fixer's lap created and left unstaged — see setAsideUncommitted. */
    let createdByFixer: string[] = [];

    const outcome = await driveReview({
      runId, mrIid, mrUrl: j.mrUrl ?? mergeRequestUrl(mrIid),
      maxFixLaps: p.maxLaps ?? 3,
      trusted: mrFeedbackConfig().authors,
      api: reviewApiFor(mrIid),
      load: () => readReviewLedger(iid),
      save: (l) => writeReviewLedger(iid, l),
      head: () => revParse(wt, 'HEAD'),
      changedFiles: (from, to) => changedFilesBetween(wt, from, to),
      fixLapsUsed: () => fixLapsUsed((readJournal(iid) ?? j).phases),
      runReviewer: (input) => {
        const notCovered = input.recheck ? undefined : lastAttempt();
        return session<ReviewerOutput>(p, { review: notCovered ? { ...input, lastAttempt: notCovered } : input });
      },
      runFixer: async (input) => {
        const before = untrackedFiles(wt);
        const answered = await session<FixerOutput>(cfgFix, { reviewFix: input });
        createdByFixer = createdUntracked(before, untrackedFiles(wt));
        return answered;
      },
      push: () => {
        const pushed = pushRunBranch(wt, branch);
        if (!pushed.ok) return pushed;
        // The push names the BRANCH. A fixer that committed somewhere else — a
        // branch of its own, a detached HEAD — leaves it with nothing to send,
        // and "pushed" would then stand behind replies that cite a commit the
        // merge request does not have.
        // Compared with the LOCAL branch — the ref that was just pushed — not
        // with the remote-tracking one, which a clone with a narrowed fetch
        // refspec never updates.
        const head = revParse(wt, 'HEAD');
        if (head !== revParse(wt, `refs/heads/${branch}`)) {
          return {
            ok: false,
            error: `${branch} was pushed, but the worktree's HEAD (${String(head).slice(0, 8)}) is not on it `
              + '— the fixer committed off the run\'s branch',
          };
        }
        return pushed;
      },
      root: wt,
      setAside: (label) => {
        const moved = setAsideUncommitted(wt, `${runId} ${label}`, createdByFixer);
        createdByFixer = [];
        return moved;
      },
      stopping: () => Boolean(opts.signal?.aborted) || existsSync(PAUSE),
      announcePark: async (body) => {
        const note = await addIssueNote(iid, body);
        if (!note.ok) return false; // not said yet: the next pass tries again
        await thread(j.slackTs ?? null, `#${iid} — code review needs a person: open thread(s) on !${mrIid}`);
        return true;
      },
      info: (line) => log.phase(line),
    });

    // findings.json is rewritten from the ledger whatever happened, so every
    // later reader sees the review as it now stands (reviewArtifact).
    const ledger = readReviewLedger(iid);
    const raised = ledger?.threads.length ?? 0;
    const open = ledger?.threads.filter((t) => !t.resolved).length ?? 0;
    const view = reviewArtifact(ledger, `Code review on !${mrIid}: ${raised} thread(s) raised, ${open} open.`);
    // Only when it says something new: a parked run comes through here every
    // tick, and a rewrite a minute makes the file look freshly graded.
    // And only once a review has actually completed: before that an empty ledger
    // would be written up as verdict 'approve' — for a review that is still owed.
    const viewFile = p.artifact ?? 'findings.json';
    if (ledger && ledger.reviewedSha !== null) {
      if (JSON.stringify(readArtifact(iid, viewFile)) !== JSON.stringify(view)) writeArtifact(iid, viewFile, view);
      prior[p.name] = view;
    }

    const lastReview = (): PhaseRecord | undefined => [...j.phases].reverse().find((rec) => rec.phase === p.name);
    const mark = (status: PhaseRecord['status'], why: string): void => {
      const now = Date.now();
      recordPhase(iid, { phase: p.name, lap: lapsOf(iid, p.name), status, startedAt: now, endedAt: now, error: why });
      j = readJournal(iid) ?? j;
    };

    switch (outcome.kind) {
      case 'done': {
        // Settled without a reviewer session having the last word — a person
        // resolved the open threads, or the run closed what was non-blocking.
        const last = lastReview()?.status;
        if (last !== 'ok' && last !== 'warned') mark('warned', 'the open review threads were settled on the merge request');
        // The fixer committed after phases that had already passed (a review
        // forced again late in a run): what they checked is no longer the code.
        // Read from the ledger's record of the fixer's last commit, not from
        // HEAD at entry: the loop is re-entered after a retry, a park or a
        // restart, and by then the commit is no longer "since entry".
        const stale = phasesStaleSince(
          list.slice(index + 1).filter((t) => !t.onDemand && t.name !== 'testcases' && !CODE_PHASES[t.name])
            .map((t) => t.name),
          j.phases, ledger?.fixedAt,
        );
        for (const name of stale) forced.add(name);
        if (stale.length) {
          log.warn(`review-fix changed the code — re-running ${stale.join(', ')}`);
          // Django runs --noreload, and this pass's app was brought up for the
          // reviewer, before the fixer committed. `app.cjs ensure` reuses a live
          // instance by worktree, so verify would drive the cases against the
          // code as it was BEFORE the fix. Stop it; the next lease starts it on
          // what is checked out now.
          if (port !== undefined && portHeldBy(runId) === port) {
            const stopped = reapPortServer(port);
            appStarting = false;
            if (stopped) log.info(`app        stopped ${stopped} process(es) on ${port} — restarting on the fixer's code`);
          }
        }
        if (isMilestone(p)) await thread(j.slackTs ?? null, milestoneText(p, view, iid));
        return null;
      }
      case 'parked':
        // Once per wait: a parked run is re-entered every tick, and a record
        // per tick is what isRepark exists to prevent.
        if (lastReview()?.status !== 'parked') mark('parked', outcome.why);
        return { kind: 'stop', status: 'parked', reason: `review: ${outcome.why}` };
      case 'retry-later':
        return { kind: 'stop', status: 'parked', reason: `review: ${outcome.why} — retrying on the next check` };
      case 'stopped':
        return existsSync(PAUSE)
          ? { kind: 'stop', status: 'aborted', reason: 'paused mid-phase — resumes when unpaused' }
          : { kind: 'stop', status: 'aborted', reason: 'the conductor asked this run to stop' };
      case 'stuck':
        // Not a park: a park is re-entered every tick, and this is the step the
        // ticks have already failed at. Blocked alerts a person and stops.
        return { kind: 'stop', status: 'blocked', reason: `review: ${outcome.why}` };
      default: {
        if (halt) return halt;
        if (outcome.phase === 'review') {
          // A reviewer that died of infrastructure is re-attempted like any phase.
          if (outcome.infra) {
            return afterFailure({ ...p, onFail: 'retry', maxRetries: 2 }, index, `review: ${outcome.why}`, true);
          }
          if (existsSync(PAUSE)) {
            return { kind: 'stop', status: 'aborted', reason: 'paused mid-phase — resumes when unpaused' };
          }
          // One that came back unusable gets two more tries — counted IN A ROW.
          // A first review and every later re-check record as `review`, and a
          // budget shared across the whole run would let two bad laps early on
          // leave a re-check, hours later, with a single attempt.
          const inARow = failuresInARow(j.phases, p.name);
          if (inARow <= 2) {
            log.warn('review failed — retrying', { attempt: inARow + 1, of: 3, why: outcome.why.slice(0, 120) });
            return { kind: 'retry', at: index };
          }
          return {
            kind: 'stop', status: 'blocked',
            reason: `review: ${outcome.why} — gave up after ${inARow} attempts in a row`,
          };
        }
        // An infra death of the fixer costs no lap and is re-attempted. Any
        // other failure is a lap spent with no answers: go round again, and the
        // loop decides from the threads still open and the laps that are left.
        if (outcome.infra) return afterFailure(cfgFix, index, `review-fix: ${outcome.why}`, true);
        log.warn('review-fix ended without answers — the lap is spent', { why: outcome.why.slice(0, 120) });
        return { kind: 'retry', at: index };
      }
    }
  }

  /**
   * Act on a verify verdict the journal already holds, without a session.
   * `undefined` when there is none to act on and verify should simply run;
   * otherwise what the run does next, with null meaning "carry on past verify".
   */
  async function resumeRecordedVerify(p: PhaseConfig, index: number): Promise<Control | null | undefined> {
    const file = p.artifact ?? 'verify.json';
    const path = artifactPath(iid, file);
    const data = readArtifact<Record<string, unknown>>(iid, file);
    const verdict = recordedVerifyVerdict({
      phases: j.phases,
      artifact: data,
      artifactMtimeMs: existsSync(path) ? statSync(path).mtimeMs : null,
      maxLaps: p.maxLaps ?? 2,
      window: lapWindowFor('verify'),
      cycleTo: p.cycleTo,
      rescopePending: Boolean(j.verifyRescopeCases?.length),
    });
    if (verdict === 'run') return undefined;
    const last = [...j.phases].reverse().find((rec) => rec.phase === 'verify')!;

    if (verdict === 'cycle') {
      const jumpTo = list.findIndex((q) => q.name === p.cycleTo);
      if (jumpTo === -1) return undefined;
      log.warn(`verify lap${last.lap} already recorded its failing case(s) and the fix lap it asked for `
        + `never ran — cycling to ${p.cycleTo} instead of running the list again`);
      logEvent('verify_verdict_resumed', { lap: last.lap, action: 'cycle' }, { runId, phase: 'verify' });
      return { kind: 'cycle', jumpTo, windowEnd: index };
    }

    log.info(`verify lap${last.lap} already recorded its failing case(s) — asking the QA gate, not running the list again`);
    const control = await settleVerifyAtGate({
      cfg: p, index, lap: last.lap, startedAt: last.startedAt, endedAt: last.endedAt, rowId: -1,
      // The lap's own turns and tokens are on its failed record already; a
      // 'resolved' re-record that repeated them would count that session twice.
      out: {
        ok: true, data, blocked: null, summary: '', turns: 0, weighted: 0,
        sessionId: last.sessionId ?? '', rateLimited: false,
      },
    });
    // The gate sets prior.verify only on the pass that applies a verdict; a
    // pass that merely finds every case settled must still hand the results on.
    if (control === null) prior.verify = readArtifact(iid, file);
    return control;
  }

  /**
   * Ask the QA gate about a verify lap whose failing cases are on record, and
   * say what the run does next — null to carry on past verify.
   *
   * One body for both ways in: straight after a lap that spent verify's budget,
   * and on a later pass that finds that lap already recorded (see
   * recordedVerifyVerdict). The second is what lets a parked run poll the gate
   * once a tick without running the case list again to get there.
   */
  async function settleVerifyAtGate(r: PhaseResult): Promise<Control | null> {
    const outcome = await verifyCaseGate(r);
    if (outcome === 'resolved') {
      // Re-record the lap as resolved so the phase reads succeeded. verifyCaseGate
      // has already set prior.verify to the rewritten (now non-failing) results.
      recordPhase(iid, {
        phase: 'verify', lap: r.lap, status: 'warned',
        startedAt: r.startedAt, endedAt: r.endedAt, model: modelFor(r.cfg),
        turns: r.out.turns, weighted: r.out.weighted, sessionId: r.out.sessionId,
        error: 'resolved by the verify-case QA gate',
      });
      j = readJournal(iid) ?? j;
      return null;
    }
    prior[r.cfg.name] = null;
    if (outcome === 'reverify') {
      // QA gave corrected steps for a `missing-steps` case: re-run verify
      // scoped to that case alone (cycle to verify itself, not implement —
      // no code changed). The scoped results merge back in the next pass.
      const vIdx = list.findIndex((q) => q.name === 'verify');
      return vIdx === -1
        ? { kind: 'stop', status: 'blocked', reason: 'verify: cannot re-run — verify is not in the phase list' }
        : { kind: 'cycle', jumpTo: vIdx, windowEnd: vIdx };
    }
    if (outcome === 'refix') {
      // QA confirmed the failure is a real bug for this ticket: cycle to
      // `implement`, not to verify. This is the one outcome that asks for
      // a code change, so every phase between implement and here re-runs
      // — the same path a first-lap verify failure takes, which is why it
      // reuses `cycleTo` rather than naming implement itself.
      const iIdx = list.findIndex((q) => q.name === r.cfg.cycleTo);
      return iIdx === -1
        ? {
            kind: 'stop', status: 'blocked',
            reason: `verify: QA confirmed a real bug but cycleTo '${r.cfg.cycleTo}' is not in the phase list`,
          }
        : { kind: 'cycle', jumpTo: iIdx, windowEnd: r.index };
    }
    return 'park' in outcome
      ? { kind: 'stop', status: 'parked', reason: `verify: ${outcome.park}` }
      : { kind: 'stop', status: 'blocked', reason: `verify: ${outcome.block}` };
  }

  /**
   * The verify-case QA gate. Reached when verify has cycled through `implement`
   * its full `maxLaps` and still records failing cases — where the run would
   * otherwise block. QA classifies each still-failing case on the ticket; this
   * applies their verdicts to verify.json in place and returns 'resolved' so the
   * run continues, or a park/block for the caller to claim while it waits.
   */
  async function verifyCaseGate(
    r: PhaseResult,
  ): Promise<'resolved' | 'reverify' | 'refix' | { park: string } | { block: string }> {
    let caseResults = (r.out.data?.results ?? []) as CaseResult[];
    const meta = new Map(
      (readArtifact<{ cases?: TestCase[] }>(iid, 'testcases.json')?.cases ?? []).map((c) => [c.id, c]),
    );
    const failing = caseResults.filter(countsAsFailure).map((c) => ({
      id: c.id, evidence: c.evidence, scenario: meta.get(c.id)?.scenario, steps: meta.get(c.id)?.steps,
    }));
    const gate = await checkVerifyGate({ iid, failing });
    if (gate.verdict === 'unavailable') return { block: VERIFY_GATE_UNAVAILABLE };

    // Apply the terminal verdicts (skip / invalid / expected / pre-existing) to verify.json in place.
    if (gate.apply.length) {
      const decisions: NonNullable<RunJournal['verifyCaseDecisions']> = [];
      const applied = caseResults.map((c) => ({ ...c }));
      for (const d of gate.apply) {
        const c = applied.find((x) => x.id === d.caseId);
        if (!c) continue;
        const by = d.by ?? 'unknown';
        if (d.verdict === 'expected') {
          c.result = 'pass';
          c.evidence = `QA (${by}) confirmed expected behaviour. ${c.evidence ?? ''}`.trim();
          decisions.push({ caseId: d.caseId, verdict: 'expected', by });
        } else if (d.verdict === 'pre-existing') {
          const issue = await createIssue(
            `${ticket.title} — ${d.caseId}: pre-existing failure (from #${iid})`,
            preExistingIssueBody(iid, ticket.title, c),
          );
          const newIid = issue.ok ? issue.data?.iid : undefined;
          c.result = 'skipped';
          c.evidence = `QA (${by}) classified pre-existing${newIid ? `; tracked as #${newIid}` : ''}. `
            + `${c.evidence ?? ''}`.trim();
          if (newIid) {
            await addIssueNote(iid,
              `**${d.caseId}** is a pre-existing issue, not caused by this change (QA: ${by}). `
              + `A separate bug has been created: #${newIid}.`);
          } else {
            log.warn(`verify-case gate: could not open a pre-existing bug for ${d.caseId}`,
              { iid, error: issue.error?.slice(0, 120) });
          }
          decisions.push({ caseId: d.caseId, verdict: 'pre-existing', by, issueIid: newIid });
        } else {
          // `skip` and `invalid` both drop the case; the verdict is kept for the audit.
          c.result = 'skipped';
          c.evidence = `QA (${by}) marked ${d.verdict}. ${c.evidence ?? ''}`.trim();
          decisions.push({ caseId: d.caseId, verdict: d.verdict, by });
        }
      }
      r.out.data = { ...r.out.data, results: applied };
      writeArtifact(iid, r.cfg.artifact ?? 'verify.json', r.out.data);
      prior.verify = r.out.data;
      j = updateJournal(iid, {
        verifyCaseDecisions: [...(j.verifyCaseDecisions ?? []), ...decisions],
      }) ?? j;
      if (decisions.length) await addIssueNote(iid, verifyDecisionsAuditBody(decisions));
      log.ok(`verify-case gate applied ${decisions.length} QA verdict(s) on #${iid}`);
      caseResults = applied;
    }

    // One reply can both confirm a real bug and supply corrected steps for a
    // different case — that is the ordinary multi-case reply, not an edge case.
    // Both are applied here before either decides where the run goes, because
    // returning on the first branch reached is what used to bank a confirmation
    // round and then throw it away.
    const confirmedCases = verifyGateRoute(gate) === 'refix';
    const scoped = verifyRescopeIsScoped(gate);

    // QA supplied corrected steps for a `missing-steps` case: write them onto the
    // case and mark the correction spent. Scoping the next verify run to only
    // that case is safe ONLY when nothing else changes the code — see below.
    if (gate.rescope.length) {
      const data = readArtifact<{ cases?: TestCase[] }>(iid, 'testcases.json');
      const cases = (data?.cases ?? []).map((c) => {
        const rs = gate.rescope.find((x) => x.caseId === c.id);
        return rs ? { ...c, steps: rs.steps } : c;
      });
      writeArtifact(iid, 'testcases.json', { ...(data ?? {}), cases });
      const missing = { ...(j.verifyMissingSteps ?? {}) };
      for (const rs of gate.rescope) {
        const st = missing[rs.caseId];
        if (st) missing[rs.caseId] = { ...st, rerunDone: true };
      }
      const decisions = gate.rescope.map((x) => ({
        caseId: x.caseId, verdict: 'missing-steps' as const, by: x.by ?? 'unknown',
        note: 'QA supplied corrected steps; re-running only this case',
      }));
      j = updateJournal(iid, {
        verifyMissingSteps: missing,
        // A scoped re-run tells the verify prompt "no code has changed since
        // the last lap, every other case keeps its verdict". When the same
        // reply also confirmed a bug, `implement` is about to run and that
        // premise is false, so the list is NOT scoped: the corrected steps are
        // already on the case and the full verify after the fix exercises them.
        ...(scoped ? { verifyRescopeCases: gate.rescope.map((x) => x.caseId) } : {}),
        verifyCaseDecisions: [...(j.verifyCaseDecisions ?? []), ...decisions],
      }) ?? j;
      await addIssueNote(iid, confirmedCases
        ? `Corrected steps recorded for ${gate.rescope.map((x) => `**${x.caseId}**`).join(', ')} — they `
          + 'will run with the rest of the list after the confirmed fix below.'
        : `Re-running ${gate.rescope.map((x) => `**${x.caseId}**`).join(', ')} with the corrected steps `
          + '— only that case, since no code changed.');
      // Only a SCOPED re-run needs the snapshot. That session runs the rescoped
      // case(s) alone and phase.ts writes its output straight to verify.json the
      // instant it returns, so without this the merge would see a one-case list;
      // reading the snapshot instead keeps every other case (passes and
      // still-unsettled fails alike). An unscoped re-run after a confirmed fix
      // re-executes the whole list, so there is nothing to preserve.
      if (scoped) writeArtifact(iid, 'verify-prescope.json', r.out.data);
      log.phase(`verify re-running ${gate.rescope.length} case(s) with QA's corrected steps`, {
        iid, cases: gate.rescope.map((x) => x.caseId).join(', '), scoped,
      });
    }

    // QA confirmed one or more cases are real bugs belonging to this ticket. The
    // results stay as they are — a confirmed failure is still a failure, and
    // `qualityGate` must keep refusing the merge over it. What changes is the lap
    // window: `verifyConfirmedAt` rebases `failedLapsOf`, which is what lets
    // verify cycle through `implement` again instead of blocking here.
    if (confirmedCases) {
      const decisions = gate.confirmed.map((d) => ({
        caseId: d.caseId, verdict: 'confirmed' as const, by: d.by ?? 'unknown',
        note: 'QA confirmed a real bug in this ticket; going back to implement',
      }));
      // The round is spent HERE, on the branch that acts on it, together with
      // the lap-window rebase and the decisions. `checkVerifyGate` only reads
      // it; committing it there is what let a mixed reply lose a round.
      j = updateJournal(iid, {
        verifyConfirmedAt: Date.now(),
        verifyConfirmed: { ...(j.verifyConfirmed ?? {}), ...gate.confirmSpend },
        verifyCaseDecisions: [...(j.verifyCaseDecisions ?? []), ...decisions],
      }) ?? j;
      // Re-arm the gate. Without this the second round is unreachable even
      // though the lap arithmetic allows it: `requestNoteId` stays set, so the
      // next entry posts no new comment and pings nobody, the confirmation is
      // correctly not re-consumed, every case lands in `pending` — and the run
      // parks, which `finish()` deliberately alerts nobody about. Nothing would
      // tell QA their round was spent or that another is wanted.
      j = rearmGate(iid, 'verifyCases') ?? j;
      // Per case, not one number across all of them: confirming TC-14 for the
      // second time and TC-09 for the first told QA both were on "round 2 of 2".
      const roundOf = (caseId: string): number =>
        (j.verifyConfirmed ?? {})[caseId]?.rounds ?? 1;
      const named = gate.confirmed
        .map((d) => `**${d.caseId}** (round ${roundOf(d.caseId)} of ${MAX_CONFIRMATIONS})`)
        .join(', ');
      await addIssueNote(iid,
        `${named} confirmed as real bug(s) for this ticket — going back to \`implement\` to fix `
        + 'them. The case(s) stay recorded as failures until they pass, so the merge is still '
        + 'blocked on them. If they still fail afterwards I will ask again here.');
      log.phase(`verify-case gate: ${gate.confirmed.length} case(s) confirmed — cycling to implement`, {
        iid, cases: gate.confirmed.map((d) => d.caseId).join(', '),
      });
      return 'refix';
    }

    // Corrected steps and nothing else: re-run verify scoped to those cases.
    if (gate.rescope.length) return 'reverify';

    // No failing cases remain → verify completes. Otherwise wait on QA.
    const stillFailing = ((r.out.data?.results ?? []) as CaseResult[]).filter(countsAsFailure);
    if (!stillFailing.length) return 'resolved';
    return {
      park: 'awaiting a QA decision on the verify case(s) still failing after two laps — a QA reviewer '
        + 'classifies each on the ticket (`skip`, `invalid`, `expected`, `pre-existing`, `missing steps` '
        + 'to supply corrected steps, or `actual bug` to send it back to implement) and the run '
        + 'continues once every one is settled',
    };
  }

  /**
   * One round of MR review feedback: triage the new threads, then either cycle
   * back to `implement` (something needs a code change — every phase up to
   * merge re-runs) or re-enter `merge` at once so it posts the replies (nothing
   * does). Rounds are counted on their own, not as failures, so review and
   * verify keep their full lap budgets inside a round.
   */
  async function feedbackRound(mergeIndex: number, signal: MrFeedbackSignal): Promise<Control> {
    // A stop or pause asked for during merge must not be spent on a triage session.
    if (opts.signal?.aborted) {
      return { kind: 'stop', status: 'aborted', reason: 'the conductor asked this run to stop' };
    }
    if (existsSync(PAUSE)) {
      return { kind: 'stop', status: 'aborted', reason: 'paused mid-phase — resumes when unpaused' };
    }

    const fcfg = mrFeedbackConfig();
    const ledger = j.mrFeedback ?? emptyLedger();

    if (roundsUsed(ledger) >= fcfg.maxRounds) {
      const reason = `mr-feedback: ${signal.threads.length} new review thread(s) on !${signal.mrIid} after `
        + `${fcfg.maxRounds} round(s) — a person takes the review from here`;
      if (j.reviewMode) {
        // A human already owns the merge on a Review run; wait for them rather than alarm.
        j = updateJournal(iid, { humanMergeCheckAt: Date.now() }) ?? j;
        return { kind: 'stop', status: 'parked', reason: `${reason}; still awaiting a human merge` };
      }
      return { kind: 'stop', status: 'blocked', reason, noRemediation: true };
    }

    const cfgT = list.find((q) => q.name === 'mr-feedback');
    if (!cfgT || !isImplemented(cfgT.name)) {
      return { kind: 'stop', status: 'blocked', reason: 'mr-feedback: the phase is missing from config/phases.json', noRemediation: true };
    }
    const leaseError = ensureLeases(cfgT);
    if (leaseError) return { kind: 'stop', status: 'blocked', reason: leaseError };
    const lap = lapsOf(iid, cfgT.name);
    const quota = checkQuota(runId, cfgT.name, lap);
    if (!quota.allowed) return { kind: 'stop', status: 'blocked', reason: `quota: ${quota.reason}` };

    const startedAt = Date.now();
    await updateCard(j.slackTs ?? '', cardState(j, [cfgT.name]));
    updateRun(runId, { phase: cfgT.name, status: 'running', owner_seen_at: Date.now() });

    const ctx: PromptCtx = {
      ticket, runId, lap, branch, worktree, port, prior, journal: j, mrThreads: signal,
    };
    const rowId = phaseStart(runId, cfgT.name, lap, modelFor(cfgT));
    const out = await runPhase({
      iid, runId, lap, cfg: cfgT,
      prompt: promptFor(cfgT, ctx),
      systemPrompt: systemPromptFor(cfgT, ctx),
      worktree, port, branch,
      signal: opts.signal,
    });
    phaseEnd(rowId, out.ok ? 'ok' : statusForFailure(cfgT, out.infra), {
      turns: out.turns, weighted: out.weighted, sessionId: out.sessionId,
      detail: out.error ?? out.blocked ?? undefined,
    });
    recordPhase(iid, {
      phase: cfgT.name, lap,
      status: out.ok ? 'ok' : statusForFailure(cfgT, out.infra),
      startedAt, endedAt: Date.now(), model: modelFor(cfgT),
      turns: out.turns, weighted: out.weighted, sessionId: out.sessionId,
      error: out.accountAction ?? out.error ?? out.blocked ?? undefined,
    });
    j = readJournal(iid) ?? j;
    await updateCard(j.slackTs ?? '', cardState(j));

    // The same stop the reconciler makes above, on the other runPhase() call
    // site: an account gate is not something re-triaging gets past, and this
    // path would otherwise spend the free infra re-attempts below on it.
    if (out.accountAction) {
      logEvent('account_action', {
        phase: cfgT.name, lap, notice: out.accountAction,
      }, { runId, phase: cfgT.name });
      return {
        kind: 'stop',
        status: 'blocked',
        reason: `${cfgT.name}: ${accountActionReason(out.accountAction, iid)}`,
        noRemediation: true,
      };
    }

    // Retrying at merge re-detects the same threads, so an infra death re-triages for free.
    if (!out.ok) return afterFailure(cfgT, mergeIndex, out.blocked ?? out.error ?? 'triage failed', out.infra);

    const items = normaliseItems(out.data, signal.threads);
    const next = startRound(ledger, { mrIid: signal.mrIid, threads: signal.threads, items, now: startedAt });
    j = updateJournal(iid, { mrFeedback: next }) ?? j;
    const round = activeRound(next)!;
    const fixes = items.filter((x) => x.disposition === 'fix').length;
    await thread(j.slackTs ?? null,
      `#${iid} — review round ${round.n} on !${signal.mrIid}: ${signal.threads.length} thread(s), `
      + `${fixes} to fix, ${items.length - fixes} to answer`);

    if (round.status === 'fixing') {
      const jumpTo = list.findIndex((q) => q.name === 'implement');
      if (jumpTo === -1) {
        return { kind: 'stop', status: 'blocked', reason: 'mr-feedback: implement is not in the phase list', noRemediation: true };
      }
      return { kind: 'cycle', jumpTo, windowEnd: mergeIndex };
    }
    return { kind: 'retry', at: mergeIndex };
  }

  /**
   * Every migration file this branch carries against the base — committed,
   * staged, modified or untracked — plus whatever implement reported, or null
   * when git could not answer.
   *
   * The diff is from the merge-base to the WORKING TREE, so an uncommitted
   * migration counts and one that landed only on the base does not.
   * implement.json's `migrationsAdded` is folded in but never relied on alone:
   * it is the session's own report, not a fact.
   */
  async function branchMigrations(): Promise<string[] | null> {
    if (!worktree) return null;
    const wt = worktree;
    const git = async (...args: string[]): Promise<string[]> => {
      const { stdout } = await exec('git', ['-C', wt, ...args], { timeout: 60_000 });
      return stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    };
    try {
      const [mergeBase] = await git('merge-base', `origin/${cfg.branches.base}`, 'HEAD');
      if (!mergeBase) return null;
      const changed = await git('diff', '--name-only', mergeBase, '--', MIGRATION_PATHSPEC);
      const untracked = await git('ls-files', '--others', '--exclude-standard', '--', MIGRATION_PATHSPEC);
      const reported = readArtifact<{ migrationsAdded?: unknown }>(iid, 'implement.json')?.migrationsAdded;
      const claimed = Array.isArray(reported)
        ? reported.filter((m): m is string => typeof m === 'string' && m.trim() !== '')
        : [];
      return [...new Set([...changed, ...untracked, ...claimed])].sort();
    } catch (err) {
      log.warn('could not list this branch\'s migrations', { error: (err as Error).message.slice(0, 160) });
      return null;
    }
  }

  /**
   * Run the on-demand `base-check` session, re-attempting an infra death in
   * place, and say what came of it.
   *
   * 'unavailable' is every way it can fail to answer that is not a death — the
   * phase switched off, no lease, a token ceiling, a session that finished
   * without an answer — and applyBaseCheck() reads it as "not confirmed", so
   * none of them can wave a failure through. Each is logged with its reason,
   * and the reason lands in the refused case's evidence. A refusal before the
   * session starts writes no journal record, because no session ran; one that
   * ran is recorded in the journal and ledger like any phase.
   *
   * 'died' and 'exhausted' are the machinery rather than a verdict (see
   * baseCheckOutcome). Only a plain infra death is re-attempted here, on a
   * LOCAL counter: base-check's own records are not what infraAttemptsOf()
   * reads for verify. That counter starts at 0 on every call, which is why
   * running out of it is 'exhausted' and stops the run — handed to verify as
   * an infra death, it bought a verify re-run and a fresh counter.
   *
   * The brake is checked before each attempt as well as after it: a session
   * started under state/PAUSE only has its tools denied, and a usage-limit
   * park would otherwise be refused by checkQuota() as 'unavailable', which
   * spends the verify lap this exists to save.
   */
  /**
   * One scoped verify re-run for the verify-eval, folded back over the full
   * list. Mirrors the QA `missing-steps` rescope and `runBaseCheck`'s inline
   * dispatch: snapshot the baseline to verify-prescope.json (the scoped session
   * overwrites verify.json with only its cases), run verify scoped to `scope`
   * with `feedback` in the prompt, then merge its fresh results back.
   *
   * Recorded as its own phase row so the cost is visible, but a death is marked
   * 'infra', never 'failed', so this re-run can never spend the implement↔verify
   * cycle budget (`failedLapsOf` ignores 'infra'). Returns the merged results,
   * or null when it could not run or the session did not finish — the caller
   * records the finding as unresolved, restores verify.json from the baseline it
   * passed in, and carries on. Never blocks.
   */
  async function runScopedVerifyForEval(
    cfgV: PhaseConfig, scope: string[], feedback: string, baseline: CaseResult[],
  ): Promise<CaseResult[] | null> {
    if (!isImplemented(cfgV.name)) return null;
    if (Boolean(opts.signal?.aborted) || existsSync(PAUSE) || quotaParked()) {
      log.warn('verify-eval re-run skipped — the run is stopped or paused');
      return null;
    }
    const leaseError = ensureLeases(cfgV);
    if (leaseError) { log.warn(`verify-eval re-run skipped — ${leaseError}`); return null; }
    const lap = lapsOf(iid, cfgV.name);
    const quota = checkQuota(runId, cfgV.name, lap);
    if (!quota.allowed) { log.warn(`verify-eval re-run skipped — quota: ${quota.reason}`); return null; }

    writeArtifact(iid, 'verify-prescope.json', { results: baseline });
    j = updateJournal(iid, { verifyRescopeCases: scope, verifyEvalFeedback: feedback }) ?? j;
    const clear = (): void => {
      j = updateJournal(iid, { verifyRescopeCases: [], verifyEvalFeedback: undefined }) ?? readJournal(iid) ?? j;
    };

    const startedAt = Date.now();
    await updateCard(j.slackTs ?? '', cardState(j, [cfgV.name]));
    updateRun(runId, { phase: cfgV.name, status: 'running', owner_seen_at: Date.now() });
    const ctx: PromptCtx = { ticket, runId, lap, branch, worktree, port, prior, journal: j };
    const rowId = phaseStart(runId, cfgV.name, lap, modelFor(cfgV));
    const out = await runPhase({
      iid, runId, lap, cfg: cfgV,
      prompt: promptFor(cfgV, ctx), systemPrompt: systemPromptFor(cfgV, ctx),
      worktree, port, branch, signal: opts.signal,
    });
    const status = out.ok ? 'ok' : 'infra';
    phaseEnd(rowId, status, {
      turns: out.turns, weighted: out.weighted, sessionId: out.sessionId,
      detail: out.error ?? out.blocked ?? undefined,
    });
    recordPhase(iid, {
      phase: cfgV.name, lap, status, startedAt, endedAt: Date.now(), model: modelFor(cfgV),
      turns: out.turns, weighted: out.weighted, sessionId: out.sessionId,
      error: out.accountAction ?? out.error ?? out.blocked ?? undefined,
    });
    clear();
    if (!out.ok) {
      log.warn(`verify-eval re-run did not finish (${out.error ?? out.blocked ?? 'no output'}) — recording unresolved`);
      return null;
    }
    const fresh = (out.data?.results ?? []) as CaseResult[];
    return mergeScopedVerify(baseline, fresh, new Set(scope));
  }

  async function runBaseCheck(): Promise<
    | { kind: 'answered'; data: BaseCheck }
    | { kind: 'unavailable'; why: string }
    | { kind: 'died' | 'exhausted'; why: string; out: Pick<PhaseOutput, 'rateLimited' | 'accountAction'> }
  > {
    const refused = (why: string): { kind: 'unavailable'; why: string } => {
      log.warn(`base-check not run — ${why}`);
      return { kind: 'unavailable', why: `no base-branch check ran (${why})` };
    };
    // Every brake pause-check.cjs enforces, so what it denies is never read as an answer.
    const stopping = (): boolean => Boolean(opts.signal?.aborted) || existsSync(PAUSE) || quotaParked();
    const cfgB = list.find((q) => q.name === 'base-check');
    if (!cfgB || !isImplemented(cfgB.name)) return refused('the base-check phase is not configured');
    const leaseError = ensureLeases(cfgB);
    if (leaseError) return refused(leaseError);

    for (let attempt = 0; ; attempt++) {
      if (stopping()) {
        log.warn('base-check not run — the run is stopped or paused');
        return { kind: 'died', why: 'the run was stopped or paused before base-check ran', out: { rateLimited: false } };
      }
      const lap = lapsOf(iid, cfgB.name);
      const quota = checkQuota(runId, cfgB.name, lap);
      if (!quota.allowed) return refused(`quota: ${quota.reason}`);

      const startedAt = Date.now();
      await updateCard(j.slackTs ?? '', cardState(j, [cfgB.name]));
      updateRun(runId, { phase: cfgB.name, status: 'running', owner_seen_at: Date.now() });

      const ctx: PromptCtx = { ticket, runId, lap, branch, worktree, port, prior, journal: j };
      const rowId = phaseStart(runId, cfgB.name, lap, modelFor(cfgB));
      const out = await runPhase({
        iid, runId, lap, cfg: cfgB,
        prompt: promptFor(cfgB, ctx),
        systemPrompt: systemPromptFor(cfgB, ctx),
        worktree, port, branch,
        signal: opts.signal,
      });
      const outcome = baseCheckOutcome(out, attempt, stopping());
      // 'infra' for every death, ahead of the onFail policy: statusForFailure()
      // answers 'warned' for a warn phase before it looks at infra, and
      // phaseSucceeded() and the card both count 'warned' as done. A session
      // that finished under the brake is a death too, whatever it answered.
      const dead = outcome.kind === 'retry' || outcome.kind === 'died' || outcome.kind === 'exhausted';
      const status = dead ? 'infra' : out.ok ? 'ok' : statusForFailure(cfgB);
      phaseEnd(rowId, status, {
        turns: out.turns, weighted: out.weighted, sessionId: out.sessionId,
        detail: out.error ?? out.blocked ?? undefined,
      });
      recordPhase(iid, {
        phase: cfgB.name, lap, status, startedAt, endedAt: Date.now(), model: modelFor(cfgB),
        turns: out.turns, weighted: out.weighted, sessionId: out.sessionId,
        error: out.accountAction ?? out.error ?? out.blocked ?? undefined,
      });
      j = readJournal(iid) ?? j;

      if (outcome.kind === 'retry') {
        log.warn('base-check died of infrastructure — re-attempting in place', {
          attempt: attempt + 1, of: MAX_BASE_CHECK_ATTEMPTS, why: (out.error ?? '').slice(0, 120),
        });
        continue;
      }
      if (outcome.kind === 'died' || outcome.kind === 'exhausted') return { ...outcome, out };
      if (outcome.kind === 'unavailable') log.warn(`base-check gave no answer — ${outcome.why}`);
      return outcome;
    }
  }

  /**
   * The blocked reason a human will read, with the machine's own findings in it.
   *
   * A block that says only "qa: the demo account cannot see the page" sends
   * someone to look at exactly what the run already looked at. Saying what was
   * tried, what it concluded and what it wants a person to do turns the ticket
   * note into the first half of the investigation instead of the start of one.
   */
  function stopReason(control: Extract<Control, { kind: 'stop' }>): string {
    if (control.status !== 'blocked' || !remediationNote) return control.reason;
    return `${control.reason}\n\n${remediationNote}`;
  }

  /**
   * Offer a blocked stop to remediation, and turn a fix back into an index.
   *
   * The third conductor-side intervention, beside the deploy overrule and the
   * verify/qa salvage, and the same shape as both: the phase's verdict stands
   * as a statement about the phase, and the conductor decides what it means for
   * the RUN. Where the other two correct a phase that was wrong about itself,
   * this one accepts that the phase was right and disputes that the run is over.
   *
   * Everything from the resumed phase onwards is forced, for the reason a cycle
   * forces its window: a fix that reaches only the phase that failed never
   * reaches the box that rejected it. `testcases` is the same exception it is
   * there — the case list is written once and pinned, or verify and qa stop
   * being comparable.
   */
  async function resumeAfterRemediation(
    control: Extract<Control, { kind: 'stop' }>, from: string,
  ): Promise<number | null> {
    if (control.status !== 'blocked' || control.noRemediation) return null;

    const resumeFrom = await attemptRemediation(from, control.reason);
    if (!resumeFrom) return null;

    const idx = list.findIndex((p) => p.name === resumeFrom);
    if (idx === -1) return null;

    for (let k = idx; k < list.length; k += 1) {
      const target = list[k]!;
      if (target.name === 'testcases' || target.onDemand) continue;
      forced.add(target.name);
    }
    log.ok(`remediation cleared the block — resuming from ${resumeFrom}`, {
      blockedIn: from, forced: [...forced].join(', '),
    });
    return idx;
  }

  /**
   * Try to remove the obstacle, rather than hand it to a person.
   *
   * Almost every block this pipeline produces is environmental — a credential
   * that was never provisioned, an account missing the group a feature is gated
   * behind, a wedged MCP server, a cap. None of those are defects in the
   * ticket's code, and all of them are diagnosable from the same box the run is
   * already on. So the run gets to look before it gives up.
   *
   * It runs through runPhase() like any other session phase, deliberately: the
   * tool policy, the write scopes, the guard hooks, the transcript and the
   * budget all apply to the phase that is allowed to change the environment
   * exactly as they apply to the ones that are not. A privileged side channel
   * here would be a hole in every guarantee the rest of the file makes.
   *
   * Returns the phase to resume from, or null when it could not help — and null
   * is the ordinary answer. The guards below all exist to make sure the run
   * reaches a person eventually: not while paused, not while dry, not while the
   * account is quota-parked, not more than MAX_REMEDIATIONS times, and never
   * twice for the same block, because a cause that survives being fixed was not
   * the cause.
   */
  async function attemptRemediation(blockedPhase: string, reason: string): Promise<string | null> {
    remediationNote = '';

    // A dry run, a pause or a quota park: see remediationFreeze().
    const frozen = remediationFreeze({
      dryRun: DRY_RUN, paused: existsSync(PAUSE), quotaParked: quotaParked(),
    });
    if (frozen !== null) {
      remediationNote = frozen;
      return null;
    }

    const cfgR = list.find((p) => p.name === 'remediate');
    if (!cfgR || !isImplemented(cfgR.name) || !schemaFor(cfgR.name)) return null;

    const already = j.remediations ?? [];
    if (already.length >= MAX_REMEDIATIONS) {
      remediationNote =
        `Self-remediation was not attempted again: this run has already spent its ` +
        `${MAX_REMEDIATIONS} attempts (${already.map((r) => `${r.phase}/${r.category}`).join(', ')}).`;
      return null;
    }
    if (already.some((r) => r.phase === blockedPhase && r.reason === reason)) {
      remediationNote =
        'Self-remediation already fixed something for this exact block and it came back — ' +
        'whatever is wrong is not the environment.';
      return null;
    }

    const lap = already.length;
    const startedAt = Date.now();
    log.warn(`${blockedPhase} would block the run — diagnosing it first`, {
      attempt: lap + 1, of: MAX_REMEDIATIONS,
    });
    await updateCard(j.slackTs ?? '', cardState(j, [cfgR.name]));
    updateRun(runId, { phase: cfgR.name, status: 'running', owner_seen_at: Date.now() });

    // No worktree, whatever this run holds: the cause is almost never inside
    // the ticket's diff, and a phase that cannot see the diff cannot be tempted
    // to fix it. The block travels in its own field rather than in `prior`,
    // which is keyed by phase name and read by every later prompt.
    const ctx: PromptCtx = {
      ticket, runId, lap, branch, port, prior, journal: j,
      block: { phase: blockedPhase, reason },
    };

    const rowId = phaseStart(runId, cfgR.name, lap, modelFor(cfgR));
    const out = await runPhase({
      iid, runId, lap, cfg: cfgR,
      prompt: promptFor(cfgR, ctx),
      systemPrompt: systemPromptFor(cfgR, ctx),
      branch,
      signal: opts.signal,
    });
    phaseEnd(rowId, out.ok ? 'ok' : statusForFailure(cfgR, out.infra), {
      turns: out.turns, weighted: out.weighted, sessionId: out.sessionId,
      detail: out.error ?? out.blocked ?? undefined,
    });

    const data = out.data ?? {};
    const category = typeof data.category === 'string' ? data.category : 'unknown';
    const changes = Array.isArray(data.changes) ? data.changes.map(String) : [];
    const diagnosis = typeof data.diagnosis === 'string' ? data.diagnosis.trim() : '';
    const humanNeeded = typeof data.humanNeeded === 'string' ? data.humanNeeded.trim() : '';
    const retryFrom = typeof data.retryFrom === 'string' ? data.retryFrom.trim() : '';
    const fixed = out.ok && data.fixed === true;

    // Recorded before anything is decided, and whatever it decided. The attempt
    // cost budget and may have changed the machine; a card and a ledger that
    // show neither would describe a run that did not happen.
    recordPhase(iid, {
      phase: cfgR.name,
      lap,
      status: out.ok ? 'ok' : statusForFailure(cfgR, out.infra),
      startedAt,
      endedAt: Date.now(),
      model: modelFor(cfgR),
      turns: out.turns,
      weighted: out.weighted,
      sessionId: out.sessionId,
      error: out.error ?? out.blocked ?? undefined,
    });
    recordRemediation(iid, {
      phase: blockedPhase, reason, category, fixed, changes, at: Date.now(),
    });
    j = readJournal(iid) ?? j;
    await updateCard(j.slackTs ?? '', cardState(j));

    if (!fixed) {
      remediationNote = [
        `Self-remediation ran and could not clear this (${category}).`,
        diagnosis ? `Diagnosis: ${diagnosis}` : '',
        humanNeeded ? `It needs a person to: ${humanNeeded}` : '',
        changes.length ? `It did change: ${changes.join('; ')}` : '',
      ].filter(Boolean).join(' ');
      log.warn('remediation could not clear the block', {
        category, why: (diagnosis || out.error || out.blocked || '').slice(0, 160),
      });
      return null;
    }

    const target = list.find((p) => p.name === retryFrom);
    if (!target || target.onDemand) {
      // Fixed, but with nowhere to go — a real answer from the schema when the
      // repair only matters to the next run. The changes still go on the note,
      // because someone is about to look at a machine that has moved.
      remediationNote = [
        `Self-remediation fixed something (${category})`,
        changes.length ? `: ${changes.join('; ')}` : '',
        `, but named no phase this run could resume from${retryFrom ? ` ('${retryFrom}')` : ''}.`,
        humanNeeded ? ` It needs a person to: ${humanNeeded}` : '',
      ].join('');
      return null;
    }

    pruneFailedLaps(retryFrom);
    log.ok(`remediation fixed a ${category} problem`, {
      changes: changes.join('; ').slice(0, 200) || 'none listed', retryFrom,
    });
    return retryFrom;
  }

  /**
   * Make a phase genuinely re-enterable — the surgery `npm run unblock` performs
   * by hand, done in-process and scoped to one phase.
   *
   * Two rules, both taken from that script because both are load-bearing. A
   * succeeded record is never dropped: the journal is what makes the rest of the
   * run cost nothing, and re-running an Opus implement lap to arrive back where
   * it started costs more than the block did. And an artifact is deleted only
   * when its phase has no surviving success, because a stale artifact from a
   * failed lap is worse than none at all — the next lap reads it as fact — while
   * an artifact belonging to an EARLIER success is what every downstream phase
   * reading `prior[name]` depends on.
   */
  function pruneFailedLaps(phase: string): void {
    const journal = readJournal(iid);
    if (!journal) return;

    const survivors = journal.phases.filter(
      (rec) => rec.phase !== phase || KEPT_STATUSES.has(rec.status),
    );
    const dropped = journal.phases.length - survivors.length;
    journal.phases = survivors;
    writeJournal(journal);
    j = journal;

    const stillSucceeds = survivors.some(
      (rec) => rec.phase === phase && (rec.status === 'ok' || rec.status === 'warned'),
    );
    if (!stillSucceeds) {
      // The phase's own artifact — whose NAME comes from phases.json, not from
      // the phase name — and the `<phase>-partial.json` that verify and qa
      // rewrite after every case. Carried into a fresh lap the partial would
      // salvage results the new lap never produced.
      const configured = list.find((p) => p.name === phase)?.artifact ?? `${phase}.json`;
      for (const name of [configured, `${phase}-partial.json`]) {
        rmSync(artifactPath(iid, name), { force: true });
      }
      delete prior[phase];
    }

    log.info(`cleared ${dropped} failed record(s) for '${phase}'`, {
      artifacts: stillSucceeds ? 'kept — a later lap succeeded' : 'deleted',
    });
  }

  /**
   * The deploy, re-derived from the box and the git graph.
   *
   * The phase decides HOW to deploy — which flags, which retry, whether to
   * restart a service. It does not get to decide WHETHER it deployed. Three
   * independent statements have to agree before qa is allowed to attribute
   * anything to this ticket: the phase claims a SHA and a healthy service, that
   * SHA contains this run's merge, and the site answers.
   */
  /**
   * Open the merge request in code, reusing one if it is already there.
   *
   * Returns an MR_SCHEMA-shaped object so the artifact and `prior.mr` look
   * exactly the same whether the session or the conductor produced them —
   * `merge` reads mrIid and cannot tell the difference. Returns null only when
   * GitLab itself refuses, which is a real block rather than a missing tool.
   */
  async function ensureMergeRequest(
    fromSession: Record<string, unknown> | null,
  ): Promise<Record<string, unknown> | null> {
    const cfgLocal = projectConfig();
    const target = cfgLocal.branches.base;

    const existing = await findMergeRequests({ sourceBranch: branch, state: 'opened' });
    const found = existing.ok ? (existing.data ?? [])[0] : undefined;
    if (found) {
      // `mr-open` opens this as a Draft so the gates have a diff to read. A
      // draft cannot be merged, and this is the path taken when the mr SESSION
      // did not run or produced nothing — so the marker has to come off here
      // too, or the run reaches `merge` and parks on an MR it opened itself.
      let title = found.title;
      if (title.startsWith('Draft:')) {
        const undrafted = title.replace(/^Draft:\s*/, '');
        const patched = await updateMergeRequest(found.iid, { title: undrafted });
        if (patched.ok) title = undrafted;
        else log.warn('could not take the Draft marker off the merge request', { mrIid: found.iid });
      }
      return {
        summary: `Reused the merge request already open for ${branch}.`,
        blocked: null,
        mrIid: found.iid,
        mrUrl: found.web_url,
        title,
        targetBranch: found.target_branch,
      };
    }

    // The session's words when it produced any, because they are the half of
    // this phase that actually needed a model.
    const impl = readArtifact<{ commits?: string[]; filesChanged?: string[] }>(iid, 'implement.json');
    const title = String(fromSession?.title ?? '').trim()
      || `${ticket.title} (#${iid})`;
    const description = String(fromSession?.description ?? '').trim()
      || [
        ticket.description?.trim() ? `${ticket.description.trim()}\n` : '',
        `Closes #${iid}.`,
        '',
        `Files changed: ${(impl?.filesChanged ?? []).length}`,
        (impl?.filesChanged ?? []).map((f) => `- \`${f}\``).join('\n'),
        '',
        `_Opened by Oneshot run \`${runId}\`. Verification and QA evidence follow as notes._`,
      ].filter(Boolean).join('\n');

    const made = await createMergeRequest({
      sourceBranch: branch, targetBranch: target, title, description,
    });
    if (!made.ok || !made.data) {
      log.error('conductor could not open the merge request', {
        status: made.status, error: made.error?.slice(0, 160),
      });
      return null;
    }
    updateJournal(iid, { mrIid: made.data.iid, mrUrl: made.data.web_url });
    updateRun(runId, { mr_iid: made.data.iid });
    return {
      summary: `Opened !${made.data.iid} from ${branch} into ${target}.`,
      blocked: null,
      mrIid: made.data.iid,
      mrUrl: made.data.web_url,
      title: made.data.title,
      targetBranch: made.data.target_branch,
    };
  }

  /**
   * Finish a run at `merge` (ONESHOT_HANDOFF_AT_MERGE): the MR is open and the
   * rest is the team's on GitLab. Recorded as done, so finish() drops the run
   * database and worktree and frees the slot; `handedOff` makes its label edit
   * take the entry and pickup labels off rather than mark the ticket merged.
   */
  async function handOff(): Promise<RunOutcome> {
    const now = Date.now();
    recordPhase(iid, {
      phase: 'merge', lap: lapsOf(iid, 'merge'), status: 'skipped', startedAt: now, endedAt: now,
      error: 'handed off: merging is the team\'s call on GitLab',
    });
    j = updateJournal(iid, { handedOff: true }) ?? j;
    if (!DRY_RUN) {
      const note = await addIssueNote(iid, handoffNote(runId, j.mrUrl));
      if (!note.ok) log.warn(`#${iid} — could not post the hand-off note: ${note.error ?? note.kind}`);
    }
    log.ok(`#${iid} handed off at merge — ${j.mrUrl ?? 'no MR recorded'}`);
    await notifyNeedsAction(
      { iid, title: j.title, url: j.url, runId }, 'handoff',
      `${j.mrUrl ?? 'the merge request'} is open; reviewing and merging it is the team's call`,
    );
    return finish(j, 'done', `handed off at merge — ${j.mrUrl ?? 'no MR recorded'}; merging is the team's call`);
  }

  async function finish(
    journal: RunJournal, status: 'done' | 'blocked' | 'aborted' | 'parked', reason?: string,
  ): Promise<RunOutcome> {
    if (status === 'parked' && isRepark({
      wasParked, parkedWhy, reason, phasesAtClaim, phasesNow: journal.phases.length,
    })) {
      return repark(journal, reason!);
    }
    journal.status = status;
    if (reason) journal.blockedWhy = reason;
    if (status === 'blocked') journal.blockedAt = Date.now();
    // Where it stopped, not only why. The last record that is not a success is
    // the phase a person needs to look at; a run that stopped between phases
    // (a yielded claim, a pause) has none, and says so rather than guessing.
    const lastBad = [...journal.phases].reverse()
      .find((p) => p.status !== 'ok' && p.status !== 'skipped' && p.status !== 'warned');
    journal.stoppedPhase = lastBad?.phase ?? journal.phases[journal.phases.length - 1]?.phase;
    journal.stoppedAt = Date.now();
    writeJournal(journal);
    updateRun(journal.runId, {
      status, ended_at: Date.now(), blocked_why: reason ?? null, owner_seen_at: Date.now(),
    });
    logEvent('run_finished', { status, reason }, { runId: journal.runId });
    // Only a real stop reaches here — a re-park returned above — so a gate is
    // told once, when the run first waits at it.
    if (status === 'parked' || status === 'blocked') {
      await notifyNeedsAction(
        { iid: journal.iid, title: journal.title, url: journal.url, runId: journal.runId }, status, reason ?? '',
      );
    }

    // Both leases go back on EVERY terminal status. Holding a port for a
    // blocked run's forensics starves the pool with nothing to show for it —
    // the worktree is where the forensics actually are. Kill the dev server the
    // run left on that port BEFORE releasing the lease, so it dies while the
    // port is still provably this run's and not something a newer run has since
    // leased. Without this a blocked run's server outlives it and the next
    // verify to lease the port drives a stale one.
    //
    // Only while the lease is still this run's. The journal keeps the port's
    // number after the lease is gone, and a run stopping before it has leased
    // again (a refusal, a gate still pending) would otherwise reap whichever run
    // holds that port now.
    if (journal.port !== undefined && portHeldBy(journal.runId) === journal.port) reapPortServer(journal.port);
    releasePort(journal.runId);
    releasePromotion(journal.runId);
    // The run's own database (src/lib/rundb.cjs) goes with a run that is over: done, or
    // aborted (a resumed one gets a fresh copy and re-migrates). Blocked and parked runs
    // keep it — both resume. After reapPortServer, so its Django is no longer connected.
    // The sweep drops whatever earlier runs left behind. Both are no-ops with per-run
    // databases off, and neither throws.
    if (status === 'done' || status === 'aborted') dropRunDatabase(journal.worktree, journal.runId, journal.iid);
    sweepRunDatabases();

    await updateCard(journal.slackTs ?? '', cardState(journal));

    // A run that healed itself twice and then finished is a different story
    // from one that sailed through, and the card tells the second story: a row
    // of green phases, with nothing to say that the machine had to be changed
    // underneath them to get there. What was changed outside the worktree is
    // exactly the part somebody may need to undo.
    const healed = journal.remediations ?? [];
    if (healed.length) {
      await thread(journal.slackTs ?? null, remediationText(journal.iid, healed));
    }

    if (status === 'blocked') {
      await alert(`#${journal.iid} ${journal.title} — BLOCKED: ${reason}`);
      if (!DRY_RUN) {
        // The testcases board label comes off too: a blocked ticket still
        // reading 'TestCase Review' tells the board it is waiting on QA when it
        // is waiting on a person to unblock it. Parked keeps it — parked at the
        // gate is the state it marks — and done is only reached via approval.
        await swapLabel(journal.iid,
          withInReview(cfg, [cfg.labels.entry, cfg.labels.testcaseReview].filter(Boolean)),
          [cfg.labels.blocked]);
        await addIssueNote(journal.iid, `Oneshot stopped: **${reason}**\n\nRun \`${journal.runId}\`.`);
        // The stop note just posted names this run and lands AFTER the claim
        // note, so every conductor reading the ticket (lib/claims.ts) now counts
        // that claim dead. Deleting it is what keeps this desk agreeing with
        // them: the resume's by-id fast path near the top of this file asks only
        // whether the note still carries this run's marker — no stop note, no
        // staleness — so a surviving note would have the resume call the claim
        // live and never re-post, while every other desk reads the ticket as
        // unowned. The fast path stays that cheap only because this delete
        // holds; do not drop it without first teaching the fast path to read
        // stop notes.
        if (!DRY_RUN && journal.claimNoteId) {
          // A failed delete is not worth stopping for — the note reads dead to
          // everyone either way — but nothing else ever comes back for it, so
          // say so rather than orphan it on the ticket in silence.
          const del = await deleteIssueNote(journal.iid, journal.claimNoteId);
          if (!del.ok) {
            log.warn(`#${journal.iid} — claim note ${journal.claimNoteId} left on the ticket: ${del.error ?? del.kind}`);
          }
          journal.claimNoteId = undefined;
          writeJournal(journal);
        }
      }
      log.error(`■ #${journal.iid} BLOCKED — ${reason}`);
      logStopDetail(journal, 'BLOCKED');
    } else if (status === 'done') {
      // The blocked label goes too. A run that was blocked and later resumed —
      // past the cooldown, through --ticket, or after a person answered it —
      // still carries it, and finishing with both "Needs Human" and "merged" on
      // the ticket tells the board a person is wanted on work that is done.
      // The local automation tests' trigger goes on in the same edit
      // (doneLabelSwap): the merge is what they wait for.
      if (!DRY_RUN && journal.handedOff) {
        const swap = handoffLabelSwap(cfg);
        const res = await swapLabel(journal.iid, swap.remove, swap.add);
        if (!res.ok) log.warn(`#${journal.iid} — could not take ${swap.remove.map((l) => `"${l}"`).join(', ')} off: ${res.error ?? res.kind}`);
      } else if (!DRY_RUN) {
        const swap = doneLabelSwap(cfg);
        const res = await swapLabel(journal.iid, swap.remove, swap.add);
        if (!res.ok) log.warn(`#${journal.iid} — could not set ${swap.add.map((l) => `"${l}"`).join(' and ')}: ${res.error ?? res.kind}`);
        else if (swap.add.length > 1) log.ok(`#${journal.iid} — marked ${swap.add.map((l) => `"${l}"`).join(' and ')}; the local automation tests take it from here`);
      }
      // The claim note has done its job — with the exit label on, nothing
      // scans this ticket again — and a claim that outlives its run is exactly
      // the stale note lib/claims.ts otherwise has to age out. 'blocked'
      // removes it too (above); an aborted or parked run expects to resume,
      // and its place in line is the note.
      if (!DRY_RUN && journal.claimNoteId) {
        const del = await deleteIssueNote(journal.iid, journal.claimNoteId);
        if (!del.ok) {
          log.warn(`#${journal.iid} — claim note ${journal.claimNoteId} left on the ticket: ${del.error ?? del.kind}`);
        }
        journal.claimNoteId = undefined;
        writeJournal(journal);
      }
      log.ok(`■ #${journal.iid} done`);
    } else {
      log.warn(`■ #${journal.iid} stopped — ${reason ?? 'aborted'}`);
      logStopDetail(journal, status === 'parked' ? 'PARKED' : 'ABORTED');
    }

    // The readable account of what happened: which phases ran, which subagents
    // each one dispatched, and the transcripts themselves. Written whether the
    // run finished or stopped, because a run that stopped is the one somebody
    // actually needs to read. Synchronous, never throws, and deliberately
    // BEFORE the teardown below — archiveRun moves the directory, and a report
    // written after that would land somewhere that no longer exists.
    const reportPath = writeRunReport(journal.iid);
    if (reportPath) log.ok(`report ${reportPath}`);

    // The Drive folder's README carries the run's final status and stop reason,
    // which no phase pass sees. Before teardown for the same reason as the report.
    await syncDrive(journal.iid);

    // The run's own trace, written by the conductor rather than by the
    // sessions. Last, and never awaited for anything that matters: a Langfuse
    // that is down must not change how a run ends.
    await exportRun(journal);

    // Teardown. Scratch goes; the journal, artifacts and transcripts stay —
    // those are the run's value. The WORKTREE stays on anything that is not a
    // completed run: 'blocked' keeps it for forensics, and 'aborted' is now a
    // resumable state, so removing it would throw away uncommitted work the
    // resumed run expects to still be there.
    reapScratch(journal.iid);
    if (journal.worktree && existsSync(journal.worktree) && status === 'done') {
      reapWorktree(journal.worktree, journal.runId);
    }

    return { runId: journal.runId, iid: journal.iid, status, reason };
  }

  /**
   * Put a parked run back exactly as it was found, and say almost nothing.
   *
   * A parked run is re-claimed on every conductor tick only to ask whether its
   * wait is over. When the answer is "not yet", nothing happened — and finish()
   * used to treat it as a run ending anyway: a `run_finished` event, a card
   * update, a database sweep, the 2 MB run report rewritten and a Langfuse
   * export, once a minute for as long as a person took to answer. #9174 logged
   * 62 of those for four waits. The claim flipped the journal and the run row
   * to 'running', so those two are restored; `stoppedAt` and `stoppedPhase` are
   * left as the first park wrote them, because that is still when and where it
   * stopped. No lease is held on this path (see the port note in runTicket), so
   * there is no server to reap.
   */
  function repark(journal: RunJournal, reason: string): RunOutcome {
    journal.status = 'parked';
    journal.blockedWhy = reason;
    writeJournal(journal);
    updateRun(journal.runId, {
      status: 'parked', ended_at: journal.stoppedAt ?? Date.now(), blocked_why: reason,
      owner_seen_at: Date.now(),
    });
    // Normally nothing is leased on this path. If something on the way here took
    // a lease, its server goes with it, by the same test finish() applies.
    if (journal.port !== undefined && portHeldBy(journal.runId) === journal.port) reapPortServer(journal.port);
    releasePort(journal.runId);
    releasePromotion(journal.runId);
    log.info(`#${journal.iid} still parked — ${reason.split('\n')[0]!.slice(0, 110)}`);
    return { runId: journal.runId, iid: journal.iid, status: 'parked', reason };
  }
}

/**
 * What the run had to change about the machine to get where it got.
 *
 * Every change is listed rather than counted. The whole point of recording them
 * precisely enough to undo is that somebody can undo them, and a thread message
 * saying "3 changes" is a message that sends them to the journal to find out
 * which.
 */
function remediationText(iid: number, healed: Remediation[]): string {
  const lines = healed.map((r) => {
    const verdict = r.fixed ? 'fixed' : 'not fixed';
    const changes = r.changes.length ? `\n   ${r.changes.join('\n   ')}` : '';
    return `• \`${r.phase}\` blocked — ${r.category}, ${verdict}${changes}`;
  });
  return `*#${iid} self-remediation* — ${healed.length} intervention` +
    `${healed.length === 1 ? '' : 's'} during this run\n${lines.join('\n')}`;
}

function isMilestone(p: PhaseConfig): boolean {
  return ['plan', 'testcases', 'review', 'verify', 'mr', 'deploy', 'qa'].includes(p.name);
}

function milestoneText(p: PhaseConfig, data: Record<string, unknown> | null, iid: number): string {
  if (!data) return `#${iid} — ${p.name} done.`;
  if (p.name === 'plan') {
    const steps = (data.steps as unknown[] | undefined)?.length ?? 0;
    return `*#${iid} plan* — ${data.approach}\n${steps} steps${data.migrations ? ' · includes a migration' : ''}`;
  }
  if (p.name === 'testcases') {
    const cases = (data.cases as Array<{ blast: string }> | undefined) ?? [];
    const high = cases.filter((c) => c.blast === 'high').length;
    const empty = (data.passesEmpty as string[] | undefined) ?? [];
    return `*#${iid} test cases* — ${cases.length} cases (${high} high blast)` +
      `${empty.length ? `\nempty passes: ${empty.join(', ')}` : ''}`;
  }
  return `*#${iid} ${p.name}* — ${data.summary ?? 'done'}`;
}

/** What the design eval reads besides the design: research's screen list and the repo its evidence cites. */
interface DesignEvalCtx {
  surfaces: UiSurface[];
  repoDir: string;
}

function researchSurfaces(research: Record<string, unknown> | null): UiSurface[] {
  const list = research?.uiSurfaces;
  return Array.isArray(list) ? (list as UiSurface[]) : [];
}

/** A repo file's text, or null when it is missing or the path leaves the repo. */
function readRepoFile(repoDir: string, rel: string): string | null {
  const full = resolve(repoDir, rel);
  if (!full.startsWith(resolve(repoDir) + sep)) return null;
  try {
    return readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Grade the request comment the gate has PREPARED, before it is posted: every
 * file the design names must be on disk and carried by that comment, and every
 * research screen must be covered. The round is recorded whatever the verdict,
 * so a request that went out short of a file says so on the ticket's own eval
 * record.
 *
 * When something is missing and the cap allows, record a repair and return
 * true so the caller re-runs `design` — nobody has been pinged yet, so nothing
 * on the ticket changes under a reviewer. A dry run posts nothing, so it has no
 * prepared comment to grade and is never sent back.
 */
function validateDesignRequest(
  iid: number, j: RunJournal, design: Record<string, unknown> | null,
  ctx: DesignEvalCtx, attachments: readonly GateAttachment[],
): boolean {
  if (DRY_RUN) return false;
  const files = checkBeforePosting({
    design: design as Partial<DesignArtifact> | null,
    attached: attachments.map((a) => a.name),
    onDisk: (f) => existsSync(join(artifactDir(iid), f)),
    surfaces: ctx.surfaces,
    evidenceHolds: (evidence, route) => routeEvidenceHolds(evidence, route, (rel) => readRepoFile(ctx.repoDir, rel)),
  });
  const round: DesignEvalRound = {
    at: new Date().toISOString(),
    attempt: j.designHtmlRepair?.attempts ?? 0,
    files,
    pass: roundPasses(files),
  };
  const record = readArtifact<DesignEvalRecord>(iid, DESIGN_EVAL_RECORD);
  writeArtifact(iid, DESIGN_EVAL_RECORD, appendRound(record, iid, round));
  const missing = missingItems(files);
  if (round.pass) log.ok(`design-eval #${iid}: all ${files.length} checks passed on the prepared request`);
  if (repairDue(j.designHtmlRepair, files)) {
    const next = nextRepair(j.designHtmlRepair, files);
    updateJournal(iid, { designHtmlRepair: next });
    log.warn(`design-eval #${iid}: back to design before posting, ${missing.length} item(s) missing`, {
      iid, attempt: next.attempts, missing,
    });
    return true;
  }
  if (missing.length) {
    log.warn(`design-eval #${iid}: repair cap reached — posting the request without ${missing.length} item(s)`, {
      iid, missing,
    });
  }
  if (j.designHtmlRepair?.pending) updateJournal(iid, { designHtmlRepair: { ...j.designHtmlRepair, pending: false } });
  return false;
}
