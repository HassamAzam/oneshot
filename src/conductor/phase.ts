/**
 * Run ONE phase: one fresh Agent SDK session, never continued into another
 * phase. The single resume is inside the phase itself: a session that ran out
 * of tries at its structured output is resumed once, only to hand back the
 * result it already reached (repairStructuredOutput).
 *
 * That is the context discipline the whole design rests on. A phase receives
 * the ticket, the prior-art brief and the ARTIFACTS of earlier phases — never
 * their transcripts — so "clear the context between tickets" needs no
 * mechanism: there is no conversation to clear.
 *
 * Structured output is enforced by the SDK (`outputFormat: json_schema`), not
 * requested in a prompt. A phase physically cannot end with prose where the
 * next phase expects a field.
 */
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  BASE_ENV, DRY_RUN, ROOT, artifactDir, envOr, modelFor, projectConfig, projectSessionEnv, runDir,
  type PhaseConfig,
} from '../lib/config.js';
import { DEFAULT_MAX_TURNS, MEMORY } from '../lib/config.js';
import { otelBaseEnv, otelSpawnEnv } from '../lib/otel.js';
import { phaseEnv, type PhaseIdentity } from '../lib/ids.js';
import { recordUsage, looksLikeUsageLimit, parkForQuota } from '../lib/quota.js';
import { artifactPath, transcriptPath, writeArtifact } from '../lib/artifacts.js';
import { logEvent } from '../lib/db.js';
import { log } from '../lib/log.js';
import { accountActionRequired } from '../lib/accountgate.js';
import { schemaFor, type JsonSchema } from './schemas.js';
import { hooksFor } from './hooks.js';
import { knownProjectId } from '../lib/gitlab.js';

export interface PhaseInput {
  iid: number;
  runId: string;
  lap: number;
  cfg: PhaseConfig;
  prompt: string;
  systemPrompt: string;
  worktree?: string;
  port?: number;
  /**
   * The run's leased branch. Reaches the session as ONESHOT_BRANCH, which is
   * what arms git-guard's "push to this ref and nothing else" rule — the rule
   * is inert while the variable is unset.
   */
  branch?: string;
  /**
   * External cancellation. Phases in a parallel group share one signal, so a
   * group that has already lost control flow can stop paying for the siblings
   * still running beside it.
   */
  signal?: AbortSignal;
  /**
   * false starts the session without the GitLab MCP server. Default true: every
   * Loop phase keeps it. The local-tests scope session passes false because the
   * conductor reads the ticket for it and puts it in the prompt, so it holds no
   * GitLab write a prompt in the ticket could talk it into.
   */
  gitlabMcp?: boolean;
}

/**
 * The error text of a session that settled `success` without the structured
 * output its schema asked for. Exported so the local-tests runner matches it
 * exactly instead of copying it: a copied literal that drifted would turn "the
 * session ended without returning a list" back into this raw text on the
 * ticket's stuck note.
 */
export const NO_STRUCTURED_OUTPUT = 'session produced no structured output despite a schema';

/**
 * The error text of a session the caller's signal withdrew. Exported for the
 * same reason: the local-tests runner charges nothing for it, and a copied
 * literal that drifted would quietly start charging every shutdown.
 */
export const CANCELLED_BY_CONDUCTOR = 'cancelled by the conductor';

/** The SDK's result subtype for a session that ran out of tries at schema-valid output. */
export const STRUCTURED_RETRIES_EXHAUSTED = 'error_max_structured_output_retries';

const REPAIR_MAX_TURNS = 4;
const REPAIR_TIMEOUT_MS = 5 * 60_000;

/**
 * What a session is told when it is resumed after running out of tries at its
 * structured output: its work is done, only the hand-back failed, so resend the
 * conclusions it already reached with every required field present. Observed
 * on #9174: a finished review dropped `verdict` on every try, then `findings`
 * too, and the SDK discarded the whole lap.
 */
export function structuredRepairPrompt(schema: JsonSchema): string {
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  return [
    'Your StructuredOutput calls were rejected: they did not match the required schema.',
    'Your work is already done. Do not investigate, edit or run anything further.',
    `Call StructuredOutput exactly once, with every required top-level field present: ${required.join(', ')}.`,
    'Reuse the conclusions you already reached, and do not drop a field to make the output shorter.',
  ].join('\n');
}

interface RepairResult {
  structured: Record<string, unknown> | null;
  turns: number;
  usage: { input: number; output: number; cache_creation: number; cache_read: number } | null;
}

/**
 * Resumes a session that ran out of tries at its structured output, with a
 * fresh retry budget and a few turns, and returns what it hands back. Bounded
 * by its own deadline: a resumed CLI can wedge like any other.
 */
export async function repairStructuredOutput(
  schema: JsonSchema, sessionId: string, options: Options, tee: string,
): Promise<RepairResult> {
  const result: RepairResult = { structured: null, turns: 0, usage: null };
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${REPAIR_TIMEOUT_MS / 60_000}m`)), REPAIR_TIMEOUT_MS);
  });
  deadline.catch(() => { /* raced below; an unraced rejection is not an error */ });
  try {
    const q = query({
      prompt: structuredRepairPrompt(schema),
      options: { ...options, resume: sessionId, maxTurns: REPAIR_MAX_TURNS, abortController: ac },
    });
    const iterator = q[Symbol.asyncIterator]();
    for (;;) {
      const nextFrame = iterator.next();
      nextFrame.catch(() => { /* abandoned if the deadline wins */ });
      const step = await Promise.race([nextFrame, deadline]);
      if (step.done === true) break;
      const msg = step.value;
      try { appendFileSync(tee, `${JSON.stringify(msg)}\n`); } catch { /* best effort */ }
      if (msg.type !== 'result') continue;
      result.turns = msg.num_turns;
      const u = msg.usage as Record<string, number> | undefined;
      if (u) {
        result.usage = {
          input: u.input_tokens ?? 0,
          output: u.output_tokens ?? 0,
          cache_creation: u.cache_creation_input_tokens ?? 0,
          cache_read: u.cache_read_input_tokens ?? 0,
        };
      }
      const structured = msg.subtype === 'success' ? msg.structured_output : undefined;
      if (structured && typeof structured === 'object') result.structured = structured as Record<string, unknown>;
      break;
    }
  } catch (err) {
    log.warn(`structured output repair failed: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return result;
}

/** Copies a schema-valid result onto the phase's output. */
function applyStructured(out: PhaseOutput, structured: Record<string, unknown>): void {
  out.data = structured;
  out.summary = String(structured.summary ?? '');
  const b = structured.blocked;
  out.blocked = typeof b === 'string' && b.trim() ? b : null;
  out.ok = out.blocked === null;
  delete out.error;
}

export interface PhaseOutput {
  ok: boolean;
  /** Schema-validated structured result, or null if the session never produced one. */
  data: Record<string, unknown> | null;
  blocked: string | null;
  summary: string;
  turns: number;
  weighted: number;
  sessionId: string;
  error?: string;
  /**
   * The failure was the machinery, not the work: cancelled, killed by a
   * signal, or out of wall clock. The runner re-attempts these in place
   * instead of spending a cycle lap on them. See PhaseRecord['status'].
   */
  infra?: boolean;
  /**
   * The bundled CLI exited on an account-level notice (lib/accountgate.ts).
   * Also `infra` — no lap is spent — but the runner stops on it instead of
   * re-attempting, because every re-attempt dies the same way.
   */
  accountAction?: string;
  rateLimited: boolean;
}

/** A session killed by a signal — never a verdict about the work. */
const SIGNAL_DEATH_RE = /terminated by signal|SIGKILL|SIGTERM|SIGSEGV/i;

/**
 * Whether a session that died with an unexplained error (typically the SDK's
 * bare "Claude Code process exited with code 1") is the machinery rather than
 * a verdict, so it costs no lap.
 *
 * A signal death, or a death before any stream message, is infra. So is a
 * session that worked for a while and then died WITHOUT a verdict: no
 * structured output, and either no result frame at all or only an
 * `error_during_execution` frame. That is the same shape as a timeout or a
 * stall, which are already infra. On #8344 one of these spent one of verify's
 * two laps on a crash, and the next lap passed every case.
 *
 * A result frame naming a budget (`error_max_turns`, structured-output
 * retries) stays a failure: the session reached the end of what it was given,
 * and re-running it unchanged would land in the same place.
 */
export function crashIsInfra(
  message: string, streamMessages: number,
  verdict: { data: unknown; resultSubtype: string | null },
): boolean {
  if (SIGNAL_DEATH_RE.test(message) || !streamMessages) return true;
  if (verdict.data) return false;
  return verdict.resultSubtype === null || verdict.resultSubtype === 'error_during_execution';
}

/**
 * What an error thrown by the session stream means once a result frame has
 * ALREADY settled the phase: nothing about the outcome, and only the infra flag
 * of a session that had not succeeded.
 *
 * The CLI (2.0.77) exits 1 after a finished session whenever a background task
 * outlives the final answer: the task's completion notice is queued as a
 * non-prompt command, streaming mode rejects it ("only prompt commands are
 * supported in streaming mode"), a second `error_during_execution` frame is
 * emitted and the process dies. The SDK then throws "Claude Code process exited
 * with code 1" from the iterator. Letting that text replace `out.error` hid what
 * each session had really reported: on #9174 fifteen sessions carried it, among
 * them an implement lap that had run out of structured-output tries and a
 * ui-evidence that had run out of turns, and both were filed as a process that
 * crashed. A verify that failed one case was journalled with it too, in place
 * of the case.
 *
 * So the settled result stands, error text included. A session that had NOT
 * succeeded still gets the same infra reading it always did, from the frame
 * that settled it.
 */
export function throwAfterSettle(
  out: Pick<PhaseOutput, 'ok' | 'data' | 'infra'>,
  message: string, streamMessages: number, settledSubtype: string | null,
): void {
  if (out.ok) return;
  if (crashIsInfra(message, streamMessages, { data: out.data, resultSubtype: settledSubtype })) {
    out.infra = true;
  }
}

/**
 * How often a long phase says it is still alive.
 *
 * A session phase is otherwise silent for up to its whole timeout — two hours
 * for `verify` — which leaves no way to tell "working" from "wedged" without
 * reading the raw transcript. One line a minute is enough to answer that at a
 * glance and far too little to drown the console.
 */
const PROGRESS_EVERY_MS = 60_000;

/**
 * No stream frame for this long means the session is stalled, not slow.
 *
 * Observed live: a verify session's stream went silent mid-response —
 * one ESTABLISHED socket, 0% CPU, the API answering fresh requests in 0.1s —
 * and the phase waited out its whole 150m wall clock for a reply that was never
 * coming, four times in one night. The only legitimate frameless stretch is a
 * single tool call in flight, and the CLI caps a Bash call at 10 minutes, so 15
 * is past any real one. Aborting here lets the infra re-attempt start on a
 * fresh connection instead of after the full budget.
 * ONESHOT_PHASE_IDLE_MIN overrides it; 0 disables the check.
 */
const IDLE_STALL_MS = Math.max(0, Number(envOr('ONESHOT_PHASE_IDLE_MIN', '15')) || 0) * 60_000;
const IDLE_CHECK_MS = 30_000;

/** Write scopes handed to hooks/write-scope.cjs. Anything outside is denied. */
function writeScopes(cfg: PhaseConfig, iid: number, worktree?: string): string[] {
  const scopes: string[] = [];
  for (const w of cfg.writes ?? []) {
    if (w === 'run') scopes.push(runDir(iid));
    else if (w === 'artifacts') scopes.push(artifactDir(iid));
    else if (w === 'memory') scopes.push(MEMORY);
    else if (w === 'worktree' && worktree) scopes.push(worktree);
  }
  return scopes;
}

/**
 * Every path a phase writes to, in one place: writeScopes(), transcriptPath()
 * and artifactPath(), all under the ticket's run directory.
 */
export function phasePaths(
  cfg: PhaseConfig, iid: number, lap: number, o: { worktree?: string },
): { scopes: string[]; transcript: string; artifact: string } {
  return {
    scopes: writeScopes(cfg, iid, o.worktree),
    transcript: transcriptPath(iid, cfg.name, lap),
    artifact: artifactPath(iid, cfg.artifact ?? `${cfg.name}.json`),
  };
}

/**
 * Tool policy.
 *
 * Structure before hooks: a phase that must not mutate GitLab simply does not
 * receive the mutation tools, so no guard has to intercept a call that cannot
 * be made. DRY_RUN removes every write tool from every phase.
 *
 * "Read-only" means the phase declares NO write scopes — not that it lacks a
 * worktree. Phases whose only output is a file under the run, artifacts or
 * memory directory (ui-evidence, memorize, deploy, demo, qa) still need Write,
 * and keying the test to the worktree scope left them one way out: a Bash
 * heredoc, the single write path write-scope.cjs cannot see. The declared
 * scopes decide WHERE a phase may write; this decides WHETHER it may at all.
 *
 * The GitLab denial list is wide deliberately. A phase kept away from
 * create_merge_request but handed create_issue_note can still publish to a
 * customer's ticket, and push_files / create_or_update_file / create_branch
 * commit through the API — around both write-scope.cjs and git-guard.cjs.
 */
export function toolPolicy(cfg: PhaseConfig): { disallowedTools: string[] } {
  const disallowed: string[] = [
    'mcp__gitlab__merge_merge_request',
    'mcp__gitlab__delete_branch',
    'mcp__gitlab__protect_branch',
    'mcp__gitlab__unprotect_branch',
    'mcp__gitlab__update_project',
    'mcp__gitlab__update_default_branch',
    // Writes NO phase has a use for, the `mr` session included. The list below
    // this one grew by naming what a phase might post; these are what the
    // server offers besides, and until the tools/list fix (src/lib/mcpprobe.ts)
    // no session on the server held any of them, so nothing had ever tried.
    // A label is project-wide — renaming or deleting "Loop" does it on every
    // teammate's ticket — and a pipeline started, retried or cancelled from a
    // session is CI nobody asked this run for.
    'mcp__gitlab__delete_issue',
    'mcp__gitlab__create_label',
    'mcp__gitlab__update_label',
    'mcp__gitlab__delete_label',
    'mcp__gitlab__create_issue_link',
    'mcp__gitlab__delete_issue_link',
    'mcp__gitlab__create_pipeline',
    'mcp__gitlab__retry_pipeline',
    'mcp__gitlab__cancel_pipeline',
    'mcp__gitlab__create_repository',
    'mcp__gitlab__fork_repository',
    'mcp__gitlab__delete_draft_note',
    // Not served today (USE_GITLAB_WIKI / USE_MILESTONE are off below); named so
    // that turning either on does not also hand out its writes.
    'mcp__gitlab__create_wiki_page',
    'mcp__gitlab__update_wiki_page',
    'mcp__gitlab__delete_wiki_page',
    'mcp__gitlab__create_milestone',
    'mcp__gitlab__edit_milestone',
    'mcp__gitlab__delete_milestone',
    'mcp__gitlab__promote_milestone',
    // Writes a file on THIS machine, at a path the caller picks, with bytes
    // whoever attached it chose — and write-scope.cjs and artifact-guard.cjs
    // only ever see Write, Edit and Bash. No phase needs it: the conductor
    // downloads a ticket's uploads itself and hands sessions local paths.
    'mcp__gitlab__download_attachment',
    // Thread and draft-note writes, for EVERY phase, `mr` included. Threads on
    // the merge request are the review loop's (src/review) and a person's; both
    // are posted and resolved from conductor code. update_merge_request_note is
    // the one tool here that resolves a thread, and a session holding it could
    // close a reviewer's finding the fixer never answered.
    'mcp__gitlab__create_merge_request_thread',
    // …and this one REPLIES inside an existing thread (a top-level note is create_note).
    'mcp__gitlab__create_merge_request_note',
    'mcp__gitlab__update_merge_request_note',
    'mcp__gitlab__create_draft_note',
    'mcp__gitlab__update_draft_note',
    'mcp__gitlab__publish_draft_note',
    'mcp__gitlab__bulk_publish_draft_notes',
  ];

  const readOnly = (cfg.writes ?? []).length === 0;
  if (readOnly) disallowed.push('Write', 'Edit', 'NotebookEdit');

  const mayTouchGitlab = cfg.name === 'mr' || cfg.name === 'document';
  if (!mayTouchGitlab) {
    disallowed.push(
      'mcp__gitlab__create_merge_request',
      'mcp__gitlab__update_merge_request',
      'mcp__gitlab__update_issue',
      'mcp__gitlab__create_issue',
      'mcp__gitlab__create_issue_note',
      'mcp__gitlab__create_merge_request_discussion_note',
      'mcp__gitlab__upload_markdown',
      'mcp__gitlab__push_files',
      'mcp__gitlab__create_or_update_file',
      'mcp__gitlab__create_branch',
      // Note writes. The review-feedback loop posts from conductor code after
      // verification; a session that could would answer a reviewer on the
      // strength of work nobody has checked yet. (Thread and draft-note writes
      // are denied to every phase, above.)
      'mcp__gitlab__create_note',
      'mcp__gitlab__update_issue_note',
    );
  }

  if (DRY_RUN) {
    disallowed.push('Write', 'Edit', 'NotebookEdit');
    disallowed.push(...[
      'create_merge_request', 'update_merge_request', 'create_issue', 'update_issue',
      'create_merge_request_note', 'create_issue_note', 'upload_markdown',
    ].map((t) => `mcp__gitlab__${t}`));
  }

  return { disallowedTools: [...new Set(disallowed)] };
}

/**
 * The GitLab MCP server, resolved to a LOCAL binary.
 *
 * Not `npx -y`: npx re-resolves against the npm registry on every spawn, and
 * this machine's npm traffic is blocked while the FortiClient VPN is up — the
 * same VPN that GitLab itself requires. The result was the worst possible
 * failure shape: the server never started, the session got no tools, and it
 * burned its entire wall-clock timeout at ZERO turns with no error.
 *
 * @zereight/mcp-gitlab is a real dependency now, so the binary is in
 * node_modules and starts offline in milliseconds.
 */
function mcpServers(): Record<string, unknown> {
  const local = join(ROOT, 'node_modules', '.bin', 'mcp-gitlab');
  const cmd = envOr('GITLAB_MCP_CMD', existsSync(local) ? local : 'npx');
  const defaultArgs = cmd === 'npx' ? '-y @zereight/mcp-gitlab' : '';
  const args = envOr('GITLAB_MCP_ARGS', defaultArgs).split(' ').filter(Boolean);
  // ONESHOT_GITLAB_TOKEN first, as src/lib/token.ts resolves it for the conductor's
  // own calls: where an operator set it (the server's bot account), a session's
  // GitLab tools must act as that same account, not as whoever's token a shared
  // GITLAB_TOKEN line happens to hold.
  const token = envOr('ONESHOT_GITLAB_TOKEN') || envOr('GITLAB_TOKEN');
  if (!token) return {};
  return {
    gitlab: {
      type: 'stdio',
      command: cmd,
      args,
      // BASE_ENV first, and it is load-bearing rather than tidy. This block
      // REPLACES the subprocess environment, and `node_modules/.bin/mcp-gitlab`
      // is a shim whose shebang is `#!/usr/bin/env node` — so with only the
      // GitLab variables here there is no PATH, `env` cannot find node, and the
      // server dies instantly with exit 127. The SDK still reports the server
      // as `connected`, and the session simply gets no mcp__gitlab__* tools at
      // all: the `mr` phase pushes its branch, finds nothing to create an MR
      // with, and blocks. Same family as the npx failure this file already
      // documents — a dependency that is configured is not a dependency that
      // runs. `npm run deps:verify` spawns it with a real environment, which is
      // why it passed while every phase went without.
      env: {
        ...BASE_ENV,
        GITLAB_PERSONAL_ACCESS_TOKEN: token,
        // The GitLab GITLAB_REPO_URL names, so a session's tools and the
        // conductor's own calls can only ever reach the same instance.
        GITLAB_API_URL: projectConfig().gitlab.apiUrl,
        // The project a session's tools address, as a NUMBER, overriding
        // whatever `project_id` the model passes: the server resolves all 78 of
        // its project call sites through `GITLAB_PROJECT_ID || projectId`.
        //
        // A model naturally passes the path form (`group/project`), which is
        // unroutable on instances behind the decoded-%2F front end that
        // src/lib/gitlab.ts already works around for our own calls. A session
        // got no such fallback: every project-scoped tool call 404'd, and the
        // phase went on without the tool it was given.
        //
        // Left out until GitLab has told us the id, which the conductor's
        // reachability probe does before any phase starts. Absent, a session is
        // exactly as it was; it is never a guessed number.
        ...(knownProjectId() === null ? {} : { GITLAB_PROJECT_ID: String(knownProjectId()) }),
        USE_PIPELINE: 'true',
        USE_GITLAB_WIKI: 'false',
        USE_MILESTONE: 'false',
      },
    },
  };
}

/** The MCP servers one session starts with: the GitLab server unless the caller opted out. */
export function sessionMcpServers(o: Pick<PhaseInput, 'gitlabMcp'>): Record<string, unknown> {
  return o.gitlabMcp === false ? {} : mcpServers();
}

/**
 * The managed app login, for the phases that can actually reach an app.
 *
 * The harness logs the app in ITSELF, reading this variable directly
 * (harness.cjs:150). A phase's environment is an allowlist, and this variable was
 * in none of its sources — not BASE_ENV, not phaseEnv() — so it reached no phase at
 * all and every harness login raised E_NO_CREDENTIALS however good the account was.
 *
 * That is not a session failing to find a workaround. The reproduction prompt tells
 * the agent to "log in with the harness exactly as the skill says" and never renders
 * a password, so the instruction could not be followed by any route. Reproduction
 * then took its documented way out — record 'inconclusive' when login keeps failing
 * — so every ticket labelled for reproduction came back inconclusive with an empty
 * `account`, which reads like a model giving up rather than a variable never passed.
 *
 * WORKTREE phases only: the app it unlocks exists nowhere else. And deliberately not
 * rendered into a prompt the way `verify`'s block does — the harness needs the value,
 * the session does not, and a prompt is transcribed. envOr() screens placeholders, so
 * an unedited `.env.example` line stays unset rather than arriving as a fake login.
 */
export function testLoginEnv(worktree?: string): Record<string, string> {
  const raw = envOr('ONESHOT_TEST_LOGIN');
  return worktree && raw ? { ONESHOT_TEST_LOGIN: raw } : {};
}

export async function runPhase(input: PhaseInput): Promise<PhaseOutput> {
  const { cfg, iid, runId, lap } = input;
  const model = modelFor(cfg);
  const identity: PhaseIdentity = {
    runId, ticket: iid, phase: cfg.name, lap, tier: cfg.tier ?? 'standard', model,
  };

  const cwd = cfg.cwd === 'worktree' && input.worktree ? input.worktree : ROOT;
  const paths = phasePaths(cfg, iid, lap, { worktree: input.worktree });
  const scopes = paths.scopes;
  const tee = paths.transcript;

  const env: Record<string, string> = {
    ...BASE_ENV,
    ...projectSessionEnv(),
    ...otelBaseEnv(),
    ...otelSpawnEnv(identity),
    ...phaseEnv(identity, {
      worktree: input.worktree, writeScopes: scopes, port: input.port, branch: input.branch,
    }),
    // The guards read the flag from the environment rather than trusting the
    // tool policy alone: DRY_RUN takes the write tools away, but Bash remains,
    // and `git push` is a mutation the tool list cannot describe.
    ...(DRY_RUN ? { ONESHOT_DRY_RUN: '1' } : {}),
    // Playwright lives in THIS repo's node_modules. Worktree phases resolve
    // node modules through a symlink into the seed repo, which does not carry
    // it, and conductor phases run at ROOT where a bare `node -e` still needs
    // the path. NODE_PATH is Node's documented fallback for exactly this.
    NODE_PATH: join(ROOT, 'node_modules'),
    ...testLoginEnv(input.worktree),
  };

  // Two ways a phase ends early, and they are not the same failure. The timer
  // is this phase overrunning its own budget; the caller's signal is the
  // conductor withdrawing the phase for reasons that have nothing to do with
  // what the session was doing. Reporting the second as a timeout would send
  // whoever reads the journal after the wrong thing entirely.
  const ac = new AbortController();
  let timedOut = false;
  // A wedged session ignores ac.abort(): if the CLI stops yielding stream
  // frames (a hung MCP call, a child that never returns), the consume loop
  // below never advances and the phase promise never settles — so the
  // conductor deadlocks forever awaiting a phase that cannot die (observed
  // live: a verify session sat wedged 4h past its own 120m timeout). After ANY
  // abort we therefore arm a short grace timer that force-settles the phase
  // even when the stream refuses to unwind. The abandoned subprocess is reaped
  // separately; the invariant this restores is that the conductor always gets
  // its phase back, on the deadline, no matter what the CLI is stuck on.
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  let forceSettle: (err: Error) => void = () => {};
  const hardDeadline = new Promise<never>((_, reject) => { forceSettle = reject; });
  const armForce = (): void => {
    if (!forceTimer) {
      forceTimer = setTimeout(() => forceSettle(new Error('the session did not unwind within the abort grace window')), 30_000);
    }
  };
  const killer = setTimeout(() => { timedOut = true; ac.abort(); armForce(); }, cfg.timeoutMin * 60_000);
  let lastFrameAt = Date.now();
  let stalled = false;
  const watchdog = IDLE_STALL_MS > 0
    ? setInterval(() => {
      if (stalled || timedOut || Date.now() - lastFrameAt < IDLE_STALL_MS) return;
      stalled = true;
      log.warn(`${cfg.name}: no stream message for ${Math.round(IDLE_STALL_MS / 60_000)}m — aborting the stalled session`);
      ac.abort();
      armForce();
    }, IDLE_CHECK_MS)
    : undefined;
  const cancel = (): void => { ac.abort(); armForce(); };
  if (input.signal) {
    if (input.signal.aborted) { ac.abort(); armForce(); }
    else input.signal.addEventListener('abort', cancel, { once: true });
  }

  const out: PhaseOutput = {
    ok: false, data: null, blocked: null, summary: '',
    turns: 0, weighted: 0, sessionId: '', rateLimited: false,
  };
  // Bounded: only frames that could name a subscription limit.
  const limitSignals: string[] = [];
  /** Stream messages seen — the only honest way to tell a wedged spawn from a slow phase. */
  let sawActivity = 0;
  /**
   * The CLI's stderr, kept so an account-action exit can be recognised after
   * the fact. Bounded at BOTH ends on purpose: an account notice is printed
   * first, before anything else runs, so the head is where it normally lands —
   * but MCP and npx startup chatter can run to tens of kilobytes, and a
   * head-only buffer then holds nothing but that chatter. Whichever end a
   * bounded buffer keeps is the end it misses the notice at, so keep both.
   */
  const STDERR_KEEP = 8_000;
  let stderrHead = '';
  let stderrTail = '';
  let settled = false;
  let settledSubtype: string | null = null;
  let turnsSoFar = 0;
  const phaseStartedAt = Date.now();
  let lastProgressAt = phaseStartedAt;
  // Running sum of usage actually seen on the wire, turn by turn. The final
  // `result` frame carries the authoritative total for a phase that finishes
  // cleanly, but a phase cancelled mid-flight never reaches one — see the
  // accounting note right after the try/catch/finally below.
  const seenUsage = { input: 0, output: 0, cache_creation: 0, cache_read: 0 };

  const schema = schemaFor(cfg.name);
  const sessionOptions: Options = {
    model,
    maxTurns: cfg.maxTurns ?? DEFAULT_MAX_TURNS,
    cwd,
    // Coding phases get the full Claude Code harness on top of ours; the
    // rest get a plain (cheaper) system prompt.
    systemPrompt: cfg.coding
      ? { type: 'preset' as const, preset: 'claude_code' as const, append: input.systemPrompt }
      : input.systemPrompt,
    // 'project' ONLY — it loads CLAUDE.md and the symlinked .claude/skills
    // in the worktree, which is all a phase needs. 'user' is deliberately
    // absent: it drags in the operator's whole personal config, and on this
    // machine that includes a `npx ccusage` statusLine that hangs behind the
    // VPN and wedged every phase before its first turn. Guards come from the
    // `hooks` option below instead, so they travel with the repo.
    settingSources: ['project'],
    hooks: hooksFor(env) as never,
    mcpServers: sessionMcpServers(input) as never,
    disallowedTools: toolPolicy(cfg).disallowedTools,
    permissionMode: 'bypassPermissions',
    // Required alongside bypassPermissions in SDK 0.1.77. The hook layer,
    // not the permission prompt, is the real gate here.
    allowDangerouslySkipPermissions: true,
    ...(schema ? { outputFormat: { type: 'json_schema' as const, schema } } : {}),
    env,
    stderr: (d: string) => {
      try { appendFileSync(tee, `${JSON.stringify({ type: 'cli-stderr', text: d })}\n`); } catch { /* best effort */ }
      if (stderrHead.length < STDERR_KEEP) stderrHead += d;
      stderrTail = (stderrTail + d).slice(-STDERR_KEEP);
    },
  };

  try {
    const q = query({ prompt: input.prompt, options: { ...sessionOptions, abortController: ac } });

    // Manual iteration, not `for await`, so each pull can be raced against the
    // hard deadline: a wedged CLI leaves `next()` pending forever, and only a
    // race lets the phase settle on the timer instead of hanging with it.
    const iterator = q[Symbol.asyncIterator]();
    for (;;) {
      const nextFrame = iterator.next();
      nextFrame.catch(() => { /* swallow if the deadline wins and we abandon it */ });
      const step = await Promise.race([nextFrame, hardDeadline]);
      if (step.done === true) break;
      const msg = step.value;
      sawActivity += 1;
      lastFrameAt = Date.now();
      if (msg.type === 'assistant') {
        turnsSoFar += 1;
        // Each assistant frame is one real, already-billed API call — this is
        // the only place that usage is observable if the phase never reaches
        // a final `result` frame (killed mid-flight, wedged, timed out).
        const turnUsage = msg.message.usage as Record<string, number> | undefined;
        if (turnUsage) {
          seenUsage.input += turnUsage.input_tokens ?? 0;
          seenUsage.output += turnUsage.output_tokens ?? 0;
          seenUsage.cache_creation += turnUsage.cache_creation_input_tokens ?? 0;
          seenUsage.cache_read += turnUsage.cache_read_input_tokens ?? 0;
        }
      }
      try {
        appendFileSync(tee, `${JSON.stringify(msg)}\n`);
      } catch { /* the tee is best-effort; never fail a phase over logging */ }

      // Short-circuit on a mid-stream usage-limit frame. The SDK reports a
      // subscription cap by returning synthetic assistant frames tagged
      // `error: "rate_limit"` with body text like "You've hit your limit ·
      // resets 4:30pm". Without this check the frames read as ordinary
      // assistant turns and the phase burns its full `maxTurns` cap (120 empty
      // turns observed live on run r-mtvd5fsj-9af5f4) before settling as
      // `error_max_turns` — hiding the real cause and wasting the budget.
      //
      // `settled` is deliberately NOT flipped here. Leaving it false lets the
      // post-loop "phase never reached a result frame" fallback record the real
      // turns this session already spent before the cap hit — otherwise a
      // rate-limited phase would land in `quota_usage` as
      // weighted: 0 for the very tokens that got us rate-limited in the first
      // place. Later result frames can't clobber anything because we break out
      // of the iterator immediately below.
      if (msg.type === 'assistant' && !settled) {
        const rec = msg as unknown as Record<string, unknown>;
        const errTag = typeof rec.error === 'string' ? rec.error : '';
        const content = (msg.message as { content?: Array<{ text?: string }> } | undefined)?.content ?? [];
        const texts = content.map((c) => c.text ?? '').join(' ');
        if (errTag === 'rate_limit' || looksLikeUsageLimit(texts)) {
          limitSignals.push(errTag, texts);
          out.error = `rate_limit: ${texts.slice(0, 200) || errTag}`;
          ac.abort();
          armForce();
          break;
        }
      }

      // Heartbeat. `turns` arrives only in the result frame, so a session that
      // is still working reports nothing about itself until it finishes —
      // counting assistant frames is the only turn number available while it
      // matters. Both numbers are shown against their caps because "which
      // budget am I about to run out of" is the actual question being asked.
      const sinceProgress = Date.now() - lastProgressAt;
      if (sinceProgress >= PROGRESS_EVERY_MS) {
        lastProgressAt = Date.now();
        const mins = Math.round((Date.now() - phaseStartedAt) / 60_000);
        log.info(`${cfg.name} working`, {
          turns: `${turnsSoFar}/${cfg.maxTurns ?? '-'}`,
          elapsed: `${mins}m/${cfg.timeoutMin}m`,
          messages: sawActivity,
        });
      }

      if (msg.type === 'result') {
        // The FIRST result frame settles the phase, and only the first.
        //
        // The SDK can emit several. Observed live: a 'success' frame carrying
        // the real turn count and usage, followed by an
        // 'error_during_execution' frame carrying zero turns and no usage.
        // Read as the outcome, the trailing frame turned a passing phase into
        // a failed one, overwrote the recorded spend with zero, and pushed its
        // own error text into limitSignals — where one rate-limit-shaped
        // string parks the entire conductor via parkForQuota on an account
        // that was never limited. Later frames stay in the tee and in the log,
        // and touch nothing that decides anything.
        if (settled) {
          log.warn(`${cfg.name}: extra result frame ignored`, { subtype: msg.subtype });
          continue;
        }
        settled = true;
        settledSubtype = String(msg.subtype);

        out.turns = msg.num_turns;
        out.sessionId = msg.session_id;

        const u = msg.usage as Record<string, number> | undefined;
        if (u) {
          out.weighted = recordUsage({
            input: u.input_tokens ?? 0,
            output: u.output_tokens ?? 0,
            cache_creation: u.cache_creation_input_tokens ?? 0,
            cache_read: u.cache_read_input_tokens ?? 0,
          }, { runId, phase: cfg.name, model });
        }

        if (msg.subtype === 'success') {
          const structured = msg.structured_output as Record<string, unknown> | undefined;
          if (structured && typeof structured === 'object') {
            applyStructured(out, structured);
          } else if (!schema) {
            out.summary = msg.result.slice(0, 400);
            out.ok = true;
          } else {
            out.error = NO_STRUCTURED_OUTPUT;
            limitSignals.push(msg.result ?? '');
          }
        } else {
          out.error = `${msg.subtype}: ${(msg.errors ?? []).join('; ').slice(0, 300)}`;
          limitSignals.push(...(msg.errors ?? []));
        }
      }
    }
  } catch (err) {
    const m = (err as Error).message ?? String(err);
    if (settled) {
      // Ahead of every other branch: a result frame is the session's own account
      // of itself, and nothing thrown after it — the CLI's exit code, an abort
      // or a watchdog that fired while the stream was closing — is a second one.
      log.warn(`${cfg.name}: the session stream failed after its result frame — the settled result stands`, {
        subtype: settledSubtype, error: m.slice(0, 160),
      });
      throwAfterSettle(out, m, sawActivity, settledSubtype);
    } else if (stalled) {
      // Not a verdict and not a budget problem: the connection to the model
      // went quiet mid-session. Kept out of limitSignals — it says nothing
      // about the account.
      out.error = `stalled: no stream message for ${Math.round(IDLE_STALL_MS / 60_000)}m after `
        + `${sawActivity} message(s) — the model connection went silent mid-session, so it was `
        + 'aborted early rather than left to run out its wall clock';
      out.infra = true;
    } else if (timedOut) {
      // `turns` is only populated by a result frame, so a session killed
      // mid-work reports zero of them however long it actually worked. Read
      // the stream instead: nothing at all means the spawn wedged, whereas
      // assistant traffic means a session that was working and simply never
      // finished. Conflating the two sends whoever reads this at a healthy MCP
      // server while the real answer is a budget that was too small.
      out.error = !sawActivity
        ? `timed out after ${cfg.timeoutMin}m without a single message — the session never `
          + 'started. Almost always a wedged MCP server spawn: run `npm run deps:verify`.'
        : `timed out after ${cfg.timeoutMin}m while still working (${sawActivity} stream `
          + 'messages, no final result). The phase needs a larger budget or less to do; any '
          + 'partial artifact it wrote on the way is the only salvageable evidence.';
      out.infra = true;
      limitSignals.push(m);
    } else if (ac.signal.aborted) {
      // A cancellation the conductor asked for reports nothing about the
      // account, so its text is kept away from the usage-limit detector.
      out.error = CANCELLED_BY_CONDUCTOR;
      out.infra = true;
    } else {
      out.error = m;
      // A signal death is the machinery, not a verdict. Note this is matched on
      // the message rather than an exit code on purpose: the SDK reports
      // "exited with code 1" on sessions that SUCCEEDED (see the trailing
      // result frame above), so an exit code proves nothing either way.
      //
      // Zero stream messages is that same claim from the other direction, and
      // it is the only signal available when the exit code lies: a session that
      // emitted nothing never reached `system:init`, so whatever killed it did
      // so before the work began and it holds no opinion about the ticket. The
      // common causes are account-level gates the bundled CLI meets first — a
      // usage limit, or a terms notice it hard-exits on — and without this they
      // are indistinguishable from a phase that ran and came back wrong, which
      // costs a lap and aborts every run whose onFail says so.
      //
      // And a session that worked, then died with no verdict at all, is the
      // same machinery failure seen later — see crashIsInfra.
      if (crashIsInfra(m, sawActivity, { data: out.data, resultSubtype: settledSubtype })) {
        out.infra = true;
      }
      limitSignals.push(m);
    }
  } finally {
    clearTimeout(killer);
    if (watchdog) clearInterval(watchdog);
    if (forceTimer) clearTimeout(forceTimer);
    input.signal?.removeEventListener('abort', cancel);
  }

  if (schema && out.sessionId && !out.data && settledSubtype === STRUCTURED_RETRIES_EXHAUSTED
    && !timedOut && !stalled && !ac.signal.aborted) {
    log.warn(`${cfg.name}: structured output ran out of tries — resuming the session once to hand it back`);
    const repair = await repairStructuredOutput(schema, out.sessionId, sessionOptions, tee);
    out.turns += repair.turns;
    if (repair.usage) out.weighted += recordUsage(repair.usage, { runId, phase: cfg.name, model });
    if (repair.structured) {
      applyStructured(out, repair.structured);
      delete out.infra;
    }
    logEvent('structured_repair', { phase: cfg.name, lap, recovered: repair.structured !== null }, { runId, phase: cfg.name });
  }

  // A phase that never reached a settling `result` frame (cancelled, timed
  // out, wedged) leaves `out.weighted` at its 0 default even though Anthropic
  // had already billed every turn it completed before that point — input and
  // cache tokens are spent the moment a turn is sent, not when the response
  // finishes. Record what was actually seen so quota_usage reflects real
  // spend instead of silently zeroing out every cancelled attempt.
  //
  // Accounting only: this does not touch out.ok/out.error/out.infra/
  // out.blocked, so it decides nothing by itself here. checkQuota() only
  // consults these numbers when budgets.enabled is true, which it is not
  // today — see config/budgets.json.
  if (!settled) {
    const hadUsage = seenUsage.input || seenUsage.output
      || seenUsage.cache_creation || seenUsage.cache_read;
    if (hadUsage) out.weighted = recordUsage(seenUsage, { runId, phase: cfg.name, model });
  }

  const signalText = limitSignals.join('\n');
  if (looksLikeUsageLimit(signalText)) {
    parkForQuota(signalText);
    out.rateLimited = true;
    out.ok = false;
  }

  // An account gate is a fact about what the CLI PRINTED, so it is read once,
  // here, off every failure path rather than from inside one of them.
  //
  // It used to live in the catch's `else` branch and only when sawActivity was
  // 0, and missed three ways. sawActivity counts EVERY stream frame including
  // `system:init`, so one frame before the exit was enough to null it. A phase
  // that timed out took the `timedOut` branch and never consulted it at all —
  // and nothing about running out of wall clock makes the notice less true.
  // And the notice could sit behind more startup chatter than the head buffer
  // held, which is what the tail is for.
  //
  // Gated on the phase having FAILED, and on nothing else: a session that
  // finished its work is not blocked on anything, whatever its stderr said on
  // the way. Marked infra for the same reason the other pre-session deaths are
  // — no lap is spent on a phase that never ran — while the runner treats it
  // as a stop rather than a re-attempt.
  if (!out.ok) {
    const action = accountActionRequired(stderrHead) ?? accountActionRequired(stderrTail);
    if (action) {
      out.accountAction = action;
      out.infra = true;
    }
  }

  if (out.data) writeArtifact(iid, cfg.artifact ?? `${cfg.name}.json`, out.data);

  logEvent('phase_done', {
    phase: cfg.name, lap, ok: out.ok, turns: out.turns,
    weighted: out.weighted, blocked: out.blocked, error: out.error,
  }, { runId, phase: cfg.name });

  const verdict = out.ok ? 'ok' : (out.blocked ? 'BLOCKED' : 'failed');
  log.phase(`${cfg.name} lap${lap} ${verdict}`, {
    model, turns: out.turns, weighted: out.weighted,
    ...(out.error ? { error: out.error.slice(0, 120) } : {}),
  });

  return out;
}
