/**
 * Config loading, path resolution, and the scrubbed environment handed to
 * every phase session.
 *
 * The env-building half of this file is the most safety-critical code in the
 * repo. The Agent SDK's `env` option REPLACES the subprocess environment
 * rather than merging into it, which is precisely what makes it a control: a
 * variable reaches a session only if it is written here. That is how
 * ANTHROPIC_API_KEY is kept out — in headless/SDK mode Claude Code never
 * prompts about a detected key, it silently uses it, and a subscription fleet
 * becomes a metered API bill with no signal that anything changed.
 */
import { readFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, userInfo } from 'node:os';
import { config as loadDotenv } from 'dotenv';
import { deskUsername } from './identity.js';
import {
  LEGACY_SELECTOR_KEYS, REPO_URL_VAR, SKIP_REPO_CHECK_VAR, expandPath as expandPathFrom, isTargetName, readEnv,
  repoCheckOverride, resolvePath, resolveTarget, scopedEnvName as scopedEnvNameFor, spellings,
  type GitlabRepo, type ResolvedPath,
} from './repourl.cjs';
import { assertDisjoint, parsePortList } from './procprobe.cjs';
import { parseMrFeedbackConfig } from '../mrfeedback/config.js';
import type { MrFeedbackConfig } from '../mrfeedback/types.js';

export const ROOT: string = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

loadDotenv({ path: join(ROOT, '.env'), quiet: true });

/**
 * Read an env var, accepting the legacy ONELOOP_ spelling for any ONESHOT_
 * name so an existing One Loop .env keeps working. ONESHOT_ wins.
 *
 * The rule itself lives in repourl.cjs, which scripts/app.cjs loads too — so a
 * variable cannot count as set here and unset there.
 */
export function envOr(name: string, fallback = ''): string {
  return readEnv(process.env, name, fallback);
}

/**
 * Whose desk this conductor is.
 *
 * Shown on the Slack card so several loops sharing one channel are tellable
 * apart, and written into the ticket's claim note so a person reading it can
 * see who to talk to. ONESHOT_OPERATOR is explicit; BOARD_OPERATOR is the same
 * fact the telemetry board already asks for, so a desk configured for the
 * board needs nothing more; the OS username is what both of those default to
 * on the board side too. Never the git author — that is deliberately the bot.
 */
export function operatorName(): string {
  const explicit = envOr('ONESHOT_OPERATOR') || envOr('BOARD_OPERATOR');
  if (explicit) return explicit;
  try { return userInfo().username; } catch { return 'oneshot'; }
}

export function envFlag(name: string): boolean {
  const v = envOr(name).toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

/**
 * Expand a leading `~` and resolve relative paths against the repo root — by
 * the same function scripts/app.cjs uses, so a path in .env means one directory
 * to both.
 */
export function expandPath(p: string): string {
  return expandPathFrom(p, ROOT);
}

// --------------------------------------------------------------- config files

function loadJson<T>(name: string): T {
  const path = join(ROOT, 'config', name);
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (err) {
    throw new Error(`Cannot read config/${name}: ${(err as Error).message}`);
  }
}

export interface ProjectConfig {
  /**
   * The project, derived from GITLAB_REPO_URL — never read from project.json,
   * which no longer names one. Reading it throws when the URL is unset or
   * invalid; nothing else on this object does, so code that only wants labels
   * or branches works on a machine that has not set the URL yet.
   *
   * There is no numeric id here on purpose. Every project endpoint accepts the
   * URL-encoded path as `:id`, and the one caller that needs the number asks
   * GitLab for it (src/lib/gitlab.ts, resolvedProjectId) rather than trusting a
   * second copy of the project's identity to agree with the first.
   */
  gitlab: GitlabRepo;
  contextRepo: { path: string; gitlabProject: string; skillsRoot: string };
  labels: {
    entry: string; entryId: number;
    // Null while a label's id has not been verified against the live project.
    // Nothing reads these ids — every check is by name — so an unverified
    // label costs nothing except the reminder that it must already exist.
    exit: string; exitId: number | null;
    blocked: string; blockedId: number;
    /**
     * Optional, off-by-default. A ticket carrying this label ALONGSIDE `entry`
     * gets three extra human sign-off pauses (plan, testcases, merge) — see
     * src/conductor/reviewgate.ts and README's "Optional human review gates".
     * Never required, never swapped by Oneshot, and absent entirely changes
     * nothing: every check that reads it is an additive `labels.includes(...)`.
     */
    review: string;
    /**
     * Optional, off-by-default board marker — never required, never gates
     * anything. Swapped onto the ticket the moment the testcases gate first
     * posts its request comment, and off again the moment that gate is
     * approved. See src/conductor/reviewgate.ts.
     */
    testcaseReview: string;
    designReview: string;
    /**
     * Put on a ticket whose reported defect `research` could not reproduce on the
     * base branch, in place of the entry label — only once a QA reviewer (config/
     * reviewers.json) has confirmed the verdict by commenting `approved`. Must exist on the project; unset
     * means the run still stops and says why, but no label is added.
     */
    notABug?: string;
    /**
     * Put on the ticket while its MR waits for a person to merge it, and taken
     * off when the run finishes or blocks — so the board shows which tickets are
     * waiting on a reviewer. Unset disables it.
     */
    inReview?: string;
    /**
     * The local automation tests mode (src/localtests), which runs after the
     * merge and never inside the Loop. `localTestsTrigger` is put on a ticket
     * by the Loop itself when it merges it, next to `exit` (mergeTriggerLabel),
     * or by a person, and starts the mode once the ticket's change is merged;
     * `localTestsRunning` replaces it while an approved list runs;
     * `localTestsDone` replaces either when the run is over, passed or failed.
     * Read through `localTestsConfig().labels`, which turns the mode off while
     * any of the three is unset, and required wherever the mode is on or the
     * Loop puts the trigger on at merge.
     */
    localTestsTrigger?: string;
    localTestsRunning?: string;
    localTestsDone?: string;
  };
  /**
   * Reproduce a reported bug on the base branch during `research` before any
   * fix is planned (skill: bug-reproduction). A run whose defect does not
   * reproduce parks for a QA reviewer; once they approve it stops, is labelled
   * `labels.notABug`, and says so on the ticket
   * and in Slack. False turns the whole step off.
   *
   * The project-wide half of the switch. The per-ticket half is the label
   * mapped to `bug-reproduction` in the research phase's `labelSkills`: both
   * must be true, so this being on does not mean every run reproduces.
   */
  bugReproduction?: boolean;
  /**
   * Apply the review gates to EVERY run, not only to tickets carrying `labels.review`
   * or touching `highScrutinyPaths`. A change of posture rather than a tuning knob:
   * with it on, every run pauses after `plan` and after `testcases`, and never merges
   * its own MR. The label and the path list are still honoured and still matter — they
   * are what keeps the consequential tickets gated if this is switched back off.
   */
  reviewAllRuns?: boolean;
  /**
   * Repo-relative path fragments whose modules are too consequential to ship
   * unwatched. A run whose plan or diff touches one gets the `Review` label's
   * gates whether or not anybody remembered to apply the label — see
   * `highScrutinyHits()` in src/conductor/reviewgate.ts. Derived at load from the
   * `paths` of every module in config/risk-modules.json, so emptying this array
   * disables nothing — drop a module's `paths` there instead.
   */
  highScrutinyPaths: string[];
  preserveLabels: string[];
  branches: { base: string; protected: string[]; prefix: string; pattern: string };
  /**
   * The ERP delivery-zone map (src/conductor/zoneguard.ts). `file` is read from
   * the work repo's origin/<base>; the guard applies only to tickets carrying
   * `guardLabel`; `yellowLabel` (grooming's yellow classification, not a record
   * that tests merged: see zoneVerdict) allows yellow areas; a ticket carrying
   * `testsLabel` is always stopped (a person writes those). Absent = no zone guard,
   * and no refusal either: that is how it ships until the map is on the base branch
   * (see _comment_zones in config/project.json for the line that switches it on).
   */
  zones?: { file: string; guardLabel: string; yellowLabel: string; testsLabel?: string };
  promotions: Array<{ from: string; to: string; auto: boolean }>;
  /**
   * The local automation tests mode's team policy (src/localtests, after the
   * merge). Read through `localTestsConfig()`, which merges it with this
   * desk's .env and the three `labels.localTests*` and checks it, never
   * directly.
   */
  localTests?: LocalTestsPolicy;
  concurrency: number;
}

/**
 * config/project.json `localTests`, as written. The `_why` keys beside each
 * field say what it is for.
 */
export interface LocalTestsPolicy {
  enabled: boolean;
  /** Every run copies this database (CREATE DATABASE … TEMPLATE); none writes to it. */
  baselineDb: string;
  pgHost: string;
  pgPort: number;
  /** '' = the libpq default, the OS user. */
  pgUser: string;
  /** Per-run copies are `<dbPrefix><iid>_<n>`, which is what cleanup matches on. */
  dbPrefix: string;
  automationRef: string;
  /** Repo-relative prefixes the scope session may change in the throwaway worktree. */
  allowedPaths: string[];
  maxSpecs: number;
  maxRunMinutes: number;
  /**
   * Unused since the step left the Loop, where a developer signed off the
   * results; still checked, because scripts/localtests.cjs mirrors this block
   * field for field (its `_why` says so).
   */
  devApproval: 'any' | 'all';
  /** Unused for the same reason: a finished run is marked done, passed or failed. */
  failuresBlock: boolean;
  /**
   * Regex SOURCE for the source branches that make an MR a branch PROMOTION,
   * not a fix (release branches, `Adhoc-YYYY-MM-DD`). Read by
   * hooks/local-tests-ready.cjs, which compiles it with the 'i' flag. Optional:
   * absent, only branches.protected marks a promotion.
   */
  releaseBranchPattern?: string;
  /**
   * The branches a ticket's own MR may be merged into for its local tests to
   * start (ERP: dev and stage). Optional: absent, `branches.base` alone. Read
   * through localTestsTargetBranches().
   */
  targetBranches?: string[];
}

/**
 * The policy merged with this desk's .env: what the local automation tests
 * mode, its two on-demand phases and scripts/localtests.cjs act on.
 */
export interface LocalTestsConfig {
  /** True only when `off` is null. */
  enabled: boolean;
  /** Why the step is off on this desk, naming the field or variable to fix. Null when it is on. */
  off: string | null;
  /** The workstream-automation clone (ONESHOT_LOCAL_TESTS_REPO). '' when unset. */
  repo: string;
  /** JSON with the keys of workstream-automation's cypress.env.json (ONESHOT_LOCAL_TESTS_CREDS). */
  credsFile: string;
  baselineDb: string;
  pg: { host: string; port: number; user: string };
  dbPrefix: string;
  automationRef: string;
  allowedPaths: string[];
  maxSpecs: number;
  maxRunMinutes: number;
  devApproval: 'any' | 'all';
  failuresBlock: boolean;
  /**
   * config/project.json `labels.localTestsTrigger` / `localTestsRunning` /
   * `localTestsDone`: what starts the mode, what a running list carries, and
   * what a finished one is marked. '' when unset, which turns the mode off.
   */
  labels: { trigger: string; running: string; done: string };
}

/**
 * The turn cap a session phase gets when its config/phases.json row omits
 * `maxTurns`. One constant because two readers need the same number: phase.ts
 * hands it to the SDK, and a prompt that quotes its own budget must quote the
 * cap the SDK will actually enforce, not a different fallback typed beside it.
 */
export const DEFAULT_MAX_TURNS = 40;

export interface PhaseConfig {
  name: string;
  n: number;
  kind: 'session' | 'code';
  tier?: 'heavy' | 'standard' | 'light';
  cwd?: 'worktree' | 'conductor';
  maxTurns?: number;
  timeoutMin: number;
  writes?: string[];
  onFail: 'skip' | 'warn' | 'abort' | 'retry' | 'cycle' | 'blocked';
  maxRetries?: number;
  cycleTo?: string;
  maxLaps?: number;
  coding?: boolean;
  needsPort?: boolean;
  /** Loaded for every ticket this phase runs on. */
  skills?: string[];
  /**
   * Ticket label -> the skill that label calls for, loaded only when the
   * ticket carries it.
   *
   * Data rather than a predicate in code, because that is all it is: a label
   * is set by whoever triages and read here, with nothing to compute. Keeping
   * it in the config is what makes the next one a single line — the skills a
   * phase can load, and the labels that decide them, are then answerable
   * without reading TypeScript.
   */
  labelSkills?: Record<string, string>;
  /**
   * A phase that runs ONLY when the ticket carries this label.
   *
   * Read case-insensitively, for the reason `labelSkills` already gives: a
   * label is typed by hand, and `design` versus `Design` must not be the
   * difference between a phase running and not when the failure is silent
   * either way.
   *
   * Applied by FILTERING the phase out of the run's list, not by skipping it
   * inside the loop. Not for an arithmetic reason: `cycleTo` resolves by name
   * and a gated phase need not carry a group, so skipping one in place breaks
   * nothing today. Filtering is the honest representation — the list a run
   * walks is the list of phases that ran, and nobody reading a journal later
   * has to work out which entries were inert.
   *
   * Not `onDemand`: that means "never scheduled, invoked out of band by the
   * conductor when something needs it" (remediate, mr-feedback). This one is
   * scheduled, in order, for the tickets it applies to.
   */
  labelGated?: string;
  agents?: string[];
  artifact?: string;
  /**
   * Concurrency marker. A maximal run of CONSECUTIVE phases sharing a group
   * value is dispatched together, so a group is only ever as wide as the
   * phases.json ordering allows — which is what keeps the config readable as a
   * sequence and stops a stray group name from parallelising two phases that
   * happen to be far apart.
   */
  group?: string;
  /**
   * A phase the executor never SCHEDULES. It still carries a position in the
   * list, a model tier, a turn cap and a write scope like any other — it is
   * simply invoked by name at the moment something needs it, and stepped over
   * by the main loop.
   *
   * The position matters even though the loop skips it: `n` is what keeps the
   * phase in the ordering the config reads as a sequence, and being in the list
   * at all is what lets ONESHOT_SKIP_PHASES switch it off exactly like the rest.
   */
  onDemand?: boolean;
  /**
   * Restrict this phase to named targets — PROJECT_TARGET, the last path
   * segment of GITLAB_REPO_URL.
   *
   * Absent — which is every phase that shipped before this field — means the
   * phase runs for every target and for no target at all, so adding the field
   * changes nothing about the pipeline anybody is already running.
   *
   * Present, the phase is dropped unless the active target is listed. That is
   * what lets a change of pipeline SHAPE ride along with the project switch
   * instead of landing on everyone the moment they pull: a phase nobody else
   * asked for is a phase nobody else gets.
   */
  targets?: string[];
}

export interface BudgetConfig {
  /** false disables every self-imposed token ceiling below. Absent means enabled. */
  enabled?: boolean;
  weights: { input: number; output: number; cache_creation: number; cache_read: number };
  window_hours: number;
  window_tokens: number;
  day_tokens: number;
  warn_pct: number;
  reserve: {
    pause_at_five_hour_pct: number;
    pause_at_seven_day_pct: number;
    signal_max_age_min: number;
  };
  ticket_tokens: number;
  phases: Record<string, number>;
  pause_defaults: { session_minutes: number; weekly_minutes: number };
}

export interface SlackConfig {
  channel: string;
  card: { editInPlace: boolean; showTokens: boolean; showElapsed: boolean; showModel: boolean };
  milestones: string[];
  mentionOn: string[];
  allowlist: string[];
  verbs: Record<string, string>;
  filler: string[];
  maxTextLen: number;
  maxCommandsPerActorPerHour: number;
  requireMention: boolean;
}

/**
 * The project and the paths derived from it, resolved once at load by the same
 * function scripts/app.cjs calls (repourl.cjs, resolveTarget). Never throws: a
 * missing or invalid GITLAB_REPO_URL leaves the name empty and is reported when
 * the project is first needed — loudly at boot and in doctor — rather than on
 * import, which tests and tooling do on machines that have not set it.
 */
const TARGET = resolveTarget(process.env, ROOT);

/**
 * The target name: the last path segment of GITLAB_REPO_URL, lower-cased —
 * `erp` for `https://<host>/group/erp`. Empty when the URL is unset or invalid.
 *
 * It names nothing on its own any more; it is the handle the derived defaults
 * (~/Documents/<name>, ~/Documents/<name>-wt) and the scoped path variables are
 * keyed by, and what name-keyed features compare against. ONESHOT_PROJECT used
 * to set it and now only gets checked against it (repocheck.ts identityFindings).
 */
export const PROJECT_TARGET: string = TARGET.name;

/**
 * The per-machine, per-project spelling of a path variable:
 * `ONESHOT_<NAME>_<VAR>`, keyed by the target name.
 *
 * A leading `ONESHOT_` is stripped before scoping so `ONESHOT_SEED_FROM` scopes
 * to `ONESHOT_ERP_SEED_FROM` rather than `ONESHOT_ERP_ONESHOT_SEED_FROM`. Empty
 * when there is no target name, rather than a `ONESHOT__WORK_REPO` nobody meant.
 */
export function scopedEnvName(envName: string): string {
  return scopedEnvNameFor(PROJECT_TARGET, envName);
}

/**
 * The project GITLAB_REPO_URL names — the same read, at load, that every path
 * above came from, so one process cannot hold two answers. Throws, naming the
 * variable and an example, when it is unset or not a GitLab project URL; only
 * asking throws, never importing.
 */
export function gitlabRepo(): GitlabRepo {
  if (!TARGET.repo) throw new Error(TARGET.error ?? `${REPO_URL_VAR} is not set`);
  return TARGET.repo;
}

/** gitlabRepo() for a caller that has to decide how loudly to fail. Never throws. */
export function repoIdentity(): { repo: GitlabRepo | null; error: string | null } {
  return { repo: TARGET.repo, error: TARGET.error };
}

let _project: ProjectConfig | null = null;
export function projectConfig(): ProjectConfig {
  if (!_project) {
    const c = loadJson<Omit<ProjectConfig, 'gitlab'>>('project.json') as ProjectConfig;
    // A getter rather than a value, so that a machine without GITLAB_REPO_URL
    // can still read labels and branches: only asking WHICH project throws.
    Object.defineProperty(c, 'gitlab', { get: gitlabRepo, enumerable: false, configurable: true });
    // Review gating only. The Plane triage router used to read this file too; it
    // now routes by the ERP repo's own .claude/zones.json (see _comment_high_scrutiny).
    const risk = loadJson<{ modules: Array<{ paths?: string[] }> }>('risk-modules.json');
    c.highScrutinyPaths = [...new Set([...(c.highScrutinyPaths ?? []), ...risk.modules.flatMap((m) => m.paths ?? [])])];
    applyProjectEnvOverrides(c);
    _project = c;
  }
  return _project;
}

/**
 * The three project.json values a server sets per machine. ONESHOT_CONCURRENCY replaces
 * `concurrency` (the file keeps 1 for a desk; a 10-slot server sets 10), CONTEXT_REPO
 * replaces `contextRepo.path` — the same variable CONTEXT_REPO below and
 * hooks/write-scope.cjs already read, so the three cannot disagree — and
 * ONESHOT_ENTRY_LABEL replaces `labels.entry`: on the shared server each harness is picked
 * up by its own name (`Oneshot` here, `Oneshot Solo` for the Solo harness), so a bare `Loop`
 * means nothing there, while a desk keeps the generic label from the file.
 */
export function applyProjectEnvOverrides(
  c: Pick<ProjectConfig, 'concurrency' | 'contextRepo'> & { labels?: Pick<ProjectConfig['labels'], 'entry'> },
  env: Record<string, string | undefined> = process.env,
): void {
  const raw = readEnv(env, 'ONESHOT_CONCURRENCY');
  if (raw) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`ONESHOT_CONCURRENCY=${raw} is not a positive whole number`);
    c.concurrency = n;
  }
  const ctx = readEnv(env, 'CONTEXT_REPO');
  if (ctx && c.contextRepo) c.contextRepo = { ...c.contextRepo, path: ctx };
  const entry = readEnv(env, 'ONESHOT_ENTRY_LABEL').trim();
  if (entry && c.labels) c.labels.entry = entry;
}

/** True unless config/project.json switches bug reproduction off. */
export function bugReproductionEnabled(): boolean {
  return projectConfig().bugReproduction !== false;
}

/**
 * Whether `phase` belongs to `target`. Compared the way PROJECT_TARGET is
 * derived — trimmed and lower-cased — so `ERP` in phases.json is the erp
 * target rather than a phase that silently never runs.
 */
export function runsForTarget(phase: Pick<PhaseConfig, 'targets'>, target: string): boolean {
  return !phase.targets || phase.targets.some((t) => t.trim().toLowerCase() === target);
}

/**
 * Refuses a `targets` list that no project's GITLAB_REPO_URL could ever select:
 * not an array, or an entry that, trimmed and lower-cased as runsForTarget
 * compares it, is not a name resolveTarget can derive for a project. The test
 * is repourl.cjs isTargetName, the URL parser's own rule rather than a copy of
 * it. It fails an entry that is blank or carries a slash or whitespace, which a
 * project's last path segment never does; one the parser refuses as a path
 * segment (`.erp`, `erp.`, `erp?`); and one ending in the `.git` it strips from
 * a clone URL (`erp.git`). Any of those would drop its phase on every project
 * without a word. There is no list of known projects to check a spelling
 * against, so a well-formed typo still drops the phase; doctor names every
 * phase the active target leaves out so that is visible.
 */
export function assertTargets(phase: Pick<PhaseConfig, 'name' | 'targets'>): void {
  if (phase.targets === undefined) return;
  const where = `config/phases.json: phase '${phase.name}'`;
  if (!Array.isArray(phase.targets)) throw new Error(`${where}: \`targets\` must be an array of project names`);
  const bad = phase.targets.filter((t) => typeof t !== 'string' || !isTargetName(t.trim().toLowerCase()));
  if (bad.length) {
    throw new Error(`${where} names target(s) no project can match: ${bad.map((t) => JSON.stringify(t)).join(', ')}. `
      + 'A target is the last path segment of GITLAB_REPO_URL, like `erp`.');
  }
}

/** Configured phases the active target leaves out, with the targets each one names. */
export function phasesOutsideTarget(): Array<{ name: string; targets: string[] }> {
  return loadJson<{ phases: PhaseConfig[] }>('phases.json').phases
    .filter((p) => !runsForTarget(p, PROJECT_TARGET))
    .map((p) => ({ name: p.name, targets: p.targets ?? [] }));
}

let _phases: PhaseConfig[] | null = null;
export function phases(): PhaseConfig[] {
  if (!_phases) {
    const skip = new Set(
      envOr('ONESHOT_SKIP_PHASES').split(',').map((s) => s.trim()).filter(Boolean),
    );
    const all = loadJson<{ phases: PhaseConfig[] }>('phases.json').phases;
    all.forEach(assertTargets);
    _phases = all
      .filter((p) => !skip.has(p.name))
      // A phase that names targets belongs to those targets only. An empty
      // array is read the same as naming none of them: the phase never runs,
      // which is a switched-off phase rather than an unrestricted one.
      .filter((p) => runsForTarget(p, PROJECT_TARGET))
      .sort((a, b) => a.n - b.n);
  }
  return _phases;
}

export function phaseByName(name: string): PhaseConfig | undefined {
  return phases().find((p) => p.name === name);
}

export interface RequiredLabel { name: string; why: string }

/**
 * Every label this harness acts on by name, with what depends on it.
 *
 * Pure and fully parameterised so the SELECTION can be tested: checking the
 * result against a live project only proves the labels it happened to list
 * exist, never that the right ones were collected. An optional label that is
 * unset is not required — an empty string is "this gate is off", not a label
 * called "". `notABug` is required only while reproduction is on, for the same
 * reason, and the three local-tests labels only while the local automation
 * tests mode is on: on any other desk nothing ever reads them. The trigger is
 * the exception: the Loop WRITES it at merge on every desk while the team has
 * the mode on (`atMerge`, mergeTriggerLabel), so it is required there too.
 *
 * `localTests` defaults to whether THIS desk has that mode on, and `atMerge` to
 * the label this desk's merges add, so doctor checks the labels exactly where
 * they will be read and written. A test passes both, so the answer does not
 * depend on the machine's .env.
 */
export function requiredLabels(
  labels: ProjectConfig['labels'],
  phaseList: Pick<PhaseConfig, 'name' | 'labelSkills' | 'labelGated'>[],
  bugReproduction: boolean,
  localTests: boolean = localTestsConfig().enabled,
  atMerge: string | null = mergeTriggerLabel(),
): RequiredLabel[] {
  const out = new Map<string, string>();
  const need = (name: string | undefined, why: string): void => {
    if (name && !out.has(name)) out.set(name, why);
  };
  need(labels.entry, 'entry — nothing is picked up without it');
  need(labels.exit, 'exit — set when the run merges');
  need(labels.blocked, 'blocked — set when a run stops for a human');
  need(labels.review, 'review gate');
  need(labels.testcaseReview, 'testcase QA gate');
  need(labels.designReview, 'design gate');
  need(labels.inReview, 'in-review marker');
  if (bugReproduction) need(labels.notABug, 'bug reproduction verdict');
  if (atMerge) need(atMerge, 'local automation tests trigger — the Loop puts it on beside the exit label at merge');
  if (localTests) {
    need(labels.localTestsTrigger, 'local automation tests trigger — the mode never starts without it');
    need(labels.localTestsRunning, 'local automation tests running marker');
    need(labels.localTestsDone, 'local automation tests done — set when a local run finishes');
  }
  for (const ph of phaseList) {
    // Before the routing loop, so a label doing both jobs reports under the
    // worse consequence: a missing routing key loses a skill, a missing gate
    // label loses the phase and the human sign-off that goes with it.
    need(ph.labelGated, `gates the '${ph.name}' phase — without it the phase never runs, and nothing says so`);
    for (const [label, skill] of Object.entries(ph.labelSkills ?? {})) {
      need(label, `routes '${skill}' to ${ph.name}`);
    }
  }
  return [...out].map(([name, why]) => ({ name, why }));
}

let _budgets: BudgetConfig | null = null;
export function budgetConfig(): BudgetConfig {
  if (!_budgets) {
    const c = loadJson<BudgetConfig>('budgets.json');
    const w = envOr('ONESHOT_WINDOW_TOKENS');
    const d = envOr('ONESHOT_DAY_TOKENS');
    const r = envOr('ONESHOT_RESERVE_PCT');
    if (w) c.window_tokens = Number(w);
    if (d) c.day_tokens = Number(d);
    if (r) c.reserve.pause_at_five_hour_pct = Number(r);
    _budgets = c;
  }
  return _budgets;
}

let _slack: SlackConfig | null = null;
export function slackConfig(): SlackConfig {
  if (!_slack) {
    const c = loadJson<SlackConfig>('slack.json');
    c.channel = envOr('ONESHOT_CHANNEL', c.channel);
    _slack = c;
  }
  return _slack;
}

/**
 * The sign-off groups, by GitLab username (config/reviewers.json).
 *
 * Not merged into `slackConfig().allowlist`, which it replaces as the review
 * gates' authorisation source: that list holds SLACK user ids, and the gates
 * now read their verdict from GitLab ticket comments, where the only identity
 * on a note is a GitLab username. Keeping one list for both would mean an id
 * from one system silently failing to match a name from the other — the
 * failure mode being a gate that waits forever, which is indistinguishable
 * from a reviewer who has not looked yet.
 *
 * Unknown roles resolve to an empty list rather than throwing: `checkApprovalGate`
 * already treats empty as `unavailable` and blocks the run, which surfaces the
 * mistake to the person who can fix it instead of killing the conductor.
 */
export interface ReviewersConfig {
  dev: string[];
  qa: string[];
  /**
   * The design gate's group. Deliberately neither `dev` nor derived from it:
   * it holds a product owner who signs off designs but not plans, and a list
   * inherited from `dev` would change whenever the plan approvers do.
   */
  design: string[];
  /**
   * The work-email domain a GitLab username is completed with to find that
   * person's SLACK id (`<username>@<emailDomain>` → `users.lookupByEmail` →
   * `<@U…>`), so a gate's approval request can @mention the people it is
   * waiting on. See `mentionsFor` in src/conductor/reviewgate.ts.
   *
   * Derived rather than stored as a second list of ids on purpose: a mapping
   * table is a third place a roster can drift out of date, and it drifts
   * silently — the failure is a reviewer who stops being mentioned, which
   * looks exactly like a reviewer who has not replied yet. The cost of
   * deriving is that it assumes the convention holds; where it does not, that
   * one person resolves to nothing and `doctor` names them.
   *
   * Empty switches mentioning off without switching notification off: the
   * request still posts to the channel, unaddressed.
   */
  emailDomain: string;
  /**
   * GitLab username → pinned Slack member id, checked BEFORE any lookup.
   *
   * A gate's ask is posted exactly once, at the moment it arms. If the lookup
   * behind that one message is rate-limited the ask goes out unaddressed and
   * the reviewer never learns they are being waited on — so the mention that
   * matters most is the one least able to tolerate a network dependency. A
   * pinned id has none.
   *
   * Anyone absent here still resolves by handle, then by email, so adding a
   * reviewer needs no id — it just makes their first mention depend on
   * `users.list` answering. `doctor` cross-checks every pinned id against the
   * live workspace, because a WRONG id mentions the wrong person, which is
   * worse than mentioning nobody.
   */
  slackIds: Record<string, string>;
}

let _reviewers: ReviewersConfig | null = null;
export function reviewersConfig(): ReviewersConfig {
  if (!_reviewers) {
    const c = loadJson<Partial<ReviewersConfig>>('reviewers.json');
    _reviewers = {
      dev: Array.isArray(c.dev) ? c.dev : [],
      qa: Array.isArray(c.qa) ? c.qa : [],
      design: Array.isArray(c.design) ? c.design : [],
      emailDomain: envOr('ONESHOT_REVIEWER_EMAIL_DOMAIN', typeof c.emailDomain === 'string' ? c.emailDomain : ''),
      slackIds: (c.slackIds && typeof c.slackIds === 'object') ? c.slackIds : {},
    };
  }
  return _reviewers;
}

/**
 * The label the Loop puts on a ticket beside `labels.exit` when it merges it:
 * the local automation tests mode's trigger, so a merged ticket goes on to its
 * Cypress run with nobody having to add anything (runner.ts finish).
 *
 * The TEAM's switch, not this desk's. A Loop desk with the mode off still puts
 * it on, and the one desk that runs the mode (docs/LOCAL-TESTS.md) picks the
 * ticket up on its next tick. Null — the merge adds `labels.exit` alone — when
 * the team has the mode off: no `localTests` block, `localTests.enabled` not
 * true, or any of the three `labels.localTests*` empty (localTestsConfig()
 * turns the mode off on every desk then, so nothing would pick the label up);
 * and on a project whose target has no `local-tests-scope` phase
 * (config/phases.json `targets`), which has no automation suite to run. Never
 * throws: finish() and the banner call it. `hasScopePhase` is for tests; it
 * defaults to this target's phase list.
 */
export function mergeTriggerLabel(
  cfg: Pick<ProjectConfig, 'localTests'> & Partial<Pick<ProjectConfig, 'labels'>> = projectConfig(),
  hasScopePhase: boolean = phaseByName('local-tests-scope') !== undefined,
): string | null {
  if (!hasScopePhase) return null;
  const block = cfg.localTests as unknown;
  if (!block || typeof block !== 'object' || (block as { enabled?: unknown }).enabled !== true) return null;
  const labels = (cfg.labels ?? {}) as Record<string, unknown>;
  const set = (field: string): string => (typeof labels[field] === 'string' ? (labels[field] as string).trim() : '');
  if (!set('localTestsRunning') || !set('localTestsDone')) return null;
  return set('localTestsTrigger') || null;
}

/**
 * A branch name this file hands to git as an argument: no leading dash (git
 * would read an option), no `..`, nothing but the characters branch names use.
 * hooks/local-tests-ready.cjs checks the same pattern.
 */
const BRANCH_NAME_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/;

/**
 * The branches a ticket's own merge request may be merged into for its local
 * automation tests to start: config/project.json `localTests.targetBranches`
 * (ERP: `dev` and `stage`), else `branches.base` alone. The tests run against
 * that merge, on whichever of them it went into. A promotion or a backmerge
 * between two of them is never the change (hooks/local-tests-ready.cjs), so a
 * fix merged into stage and carried to dev later is tested once.
 *
 * Null when the field is there but is not a list of branch names; the
 * readiness check then holds every ticket with the field named, as it does for
 * an unusable releaseBranchPattern. Never throws.
 */
export function localTestsTargetBranches(
  cfg: Pick<ProjectConfig, 'localTests'> & Partial<Pick<ProjectConfig, 'branches'>> = projectConfig(),
): string[] | null {
  const block = cfg.localTests as unknown;
  const v = block && typeof block === 'object' ? (block as { targetBranches?: unknown }).targetBranches : undefined;
  if (v === undefined) return [cfg.branches?.base || 'dev'];
  if (!Array.isArray(v) || v.length === 0
    || !v.every((b) => typeof b === 'string' && BRANCH_NAME_RE.test(b.trim()))) return null;
  return [...new Set((v as string[]).map((b) => b.trim()))];
}

/**
 * A database name this file is willing to have written into SQL: lower-case,
 * unquoted, within Postgres's 63-byte limit. Anything else would need quoting,
 * and a name that needs quoting is a name nobody meant.
 */
const PG_IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * The local automation tests mode for THIS desk: config/project.json
 * `localTests` (the team's policy) and `labels.localTests*` (the three labels
 * the mode reads and writes) merged with .env (where this desk's clone,
 * credentials and Postgres are).
 *
 * Never throws, because the conductor asks on every tick and doctor asks while
 * listing labels. Anything that would make the mode misbehave turns it OFF and
 * `off` says which field or variable to fix — the block missing, `enabled` not
 * true, ONESHOT_LOCAL_TESTS_REPO unset, a field of the wrong shape, or one of
 * the three labels unset (a mode with no trigger label has nothing to pick up,
 * and one with no done label could never finish a ticket). Checked
 * field by field rather than cast, because a wrong value here is silent: the
 * database names are written into SQL, and a non-numeric cap is a run that is
 * never stopped. Not cached. `cfg` and `env` are for tests.
 *
 * Credentials are a PATH here, never a value: the run merges them into a mode-600
 * cypress.env.json inside the throwaway state/runs/<iid>/wsa-run worktree, removed
 * at cleanup, and they reach no phase session.
 */
export function localTestsConfig(
  cfg: Pick<ProjectConfig, 'localTests'> & Partial<Pick<ProjectConfig, 'labels'>> = projectConfig(),
  env: Record<string, string | undefined> = process.env,
): LocalTestsConfig {
  const block = cfg.localTests as unknown;
  const p = (block && typeof block === 'object' ? block : {}) as Record<string, unknown>;
  const problems: string[] = [];
  const reject = <T>(what: string, fallback: T): T => {
    problems.push(what);
    return fallback;
  };

  /** A policy field, or this desk's .env override of it — named either way, so the message says what to edit. */
  type Source = { v: unknown; name: string };
  const policy = (field: string): Source => ({ v: p[field], name: `localTests.${field}` });
  const merged = (envName: string, field: string): Source => {
    const e = readEnv(env, envName);
    return e ? { v: e, name: envName } : policy(field);
  };
  const ident = ({ v, name }: Source): string =>
    (typeof v === 'string' && PG_IDENT_RE.test(v) ? v : reject(`${name} must be a lower-case Postgres name`, ''));
  const text = ({ v, name }: Source, emptyOk = false): string =>
    (typeof v === 'string' && (emptyOk || v.trim() !== '')
      ? v.trim()
      : reject(`${name} must be ${emptyOk ? 'a string' : 'a non-empty string'}`, ''));
  const whole = ({ v, name }: Source, max?: number): number => {
    const n = typeof v === 'string' ? Number(v) : v;
    return typeof n === 'number' && Number.isInteger(n) && n > 0 && (max === undefined || n <= max)
      ? n
      : reject(`${name} must be a whole number above 0${max === undefined ? '' : ` and at most ${max}`}`, 0);
  };

  const baselineDb = ident(merged('ONESHOT_LOCAL_TESTS_BASELINE_DB', 'baselineDb'));
  const dbPrefix = ident(policy('dbPrefix'));
  if (baselineDb && dbPrefix && baselineDb.startsWith(dbPrefix)) {
    reject('localTests.dbPrefix is the start of the baseline database name, so cleanup would match the baseline', null);
  }
  const allowed = p.allowedPaths;
  const allowedPaths = Array.isArray(allowed) && allowed.length > 0
    && allowed.every((a) => typeof a === 'string' && a.trim() !== '')
    ? (allowed as string[]).map((a) => a.trim())
    : reject<string[]>('localTests.allowedPaths must be a non-empty list of repo-relative paths', []);
  const names = (cfg.labels ?? {}) as Record<string, unknown>;
  const label = (field: string): string => text({ v: names[field], name: `labels.${field}` });

  const out: Omit<LocalTestsConfig, 'enabled' | 'off'> = {
    repo: expandPath(readEnv(env, 'ONESHOT_LOCAL_TESTS_REPO')),
    credsFile: expandPath(readEnv(env, 'ONESHOT_LOCAL_TESTS_CREDS', '~/.config/oneshot/cypress-env.json')),
    baselineDb,
    pg: {
      host: text(merged('ONESHOT_LOCAL_TESTS_PG_HOST', 'pgHost')),
      port: whole(merged('ONESHOT_LOCAL_TESTS_PG_PORT', 'pgPort'), 65535),
      user: text(merged('ONESHOT_LOCAL_TESTS_PG_USER', 'pgUser'), true),
    },
    dbPrefix,
    automationRef: text(policy('automationRef')),
    allowedPaths,
    maxSpecs: whole(policy('maxSpecs')),
    maxRunMinutes: whole(policy('maxRunMinutes')),
    devApproval: p.devApproval === 'any' || p.devApproval === 'all'
      ? p.devApproval
      : reject("localTests.devApproval must be 'any' or 'all'", 'any'),
    failuresBlock: typeof p.failuresBlock === 'boolean'
      ? p.failuresBlock
      : reject('localTests.failuresBlock must be true or false', false),
    labels: {
      trigger: label('localTestsTrigger'),
      running: label('localTestsRunning'),
      done: label('localTestsDone'),
    },
  };

  // Most specific first: a desk that never set the repo is told that, not
  // about a policy field it has no reason to care about yet.
  let off: string | null = null;
  if (!block || typeof block !== 'object') off = 'config/project.json has no `localTests` block';
  else if (p.enabled !== true) off = 'switched off in config/project.json (`localTests.enabled`)';
  else if (!out.repo) off = 'ONESHOT_LOCAL_TESTS_REPO is not set on this desk';
  else if (problems.length) off = `\`localTests\` is not usable: ${problems.join('; ')}`;
  return { enabled: off === null, off, ...out };
}

let _mrFeedback: MrFeedbackConfig | null = null;
/** config/mr-feedback.json, validated. A missing file is the feature switched off. */
export function mrFeedbackConfig(): MrFeedbackConfig {
  if (!_mrFeedback) {
    const present = existsSync(join(ROOT, 'config', 'mr-feedback.json'));
    _mrFeedback = parseMrFeedbackConfig(present ? loadJson<unknown>('mr-feedback.json') : {}, reviewersConfig());
  }
  return _mrFeedback;
}

export function modelFor(phase: PhaseConfig): string {
  const m = loadJson<{
    tiers: Record<string, string>;
    narrator: string;
    overrides: Record<string, string>;
  }>('models.json');
  const tier = m.overrides[phase.name] ?? phase.tier ?? 'standard';
  const model = m.tiers[tier];
  if (!model) throw new Error(`config/models.json has no tier '${tier}' (phase ${phase.name})`);
  return model;
}

export function narratorModel(): string {
  const m = loadJson<{ tiers: Record<string, string>; narrator: string }>('models.json');
  return m.tiers[m.narrator] ?? m.tiers.light ?? 'claude-haiku-4-5-20251001';
}

// ------------------------------------------------------------------ paths

export const DRY_RUN = envFlag('DRY_RUN');
/**
 * The GitLab username this desk claims ASSIGNED tickets as.
 *
 * Not configuration. It is whoever this desk's GitLab token belongs to, resolved
 * once at boot by asking GitLab (src/lib/identity.ts), so the account that claims
 * a ticket is always the account that will comment, push and merge on it.
 *
 * Use gitlabUsername() rather than the const: the const is captured at module
 * load, which is before boot has asked.
 */
export const GITLAB_USERNAME = deskUsername();
export function gitlabUsername(): string { return deskUsername(); }

/**
 * ONESHOT_PICKUP_ANY_ASSIGNEE=1: this conductor works every ticket carrying the
 * entry label, whoever is assigned — the assignee is the person watching the
 * run, not the machine running it. Ownership then rests on claim notes alone:
 * another conductor's claim keeps this one off until a stop note ends it, however
 * old (see foreignOwner). Off by default, so a desk only takes its own and
 * unassigned tickets.
 */
export function pickupAnyAssignee(): boolean { return envFlag('ONESHOT_PICKUP_ANY_ASSIGNEE'); }

/**
 * ONESHOT_PICKUP_ONLY=9174,9187: this conductor works only these tickets, on top
 * of every other rule. Null when unset or empty, which means no limit. Entries that
 * are not positive integers are ignored rather than read as "no limit", so a typo
 * narrows the list instead of opening it.
 */
export function pickupOnly(): Set<number> | null {
  const raw = envOr('ONESHOT_PICKUP_ONLY').trim();
  if (!raw) return null;
  return new Set(raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0));
}

/**
 * ONESHOT_PICKUP_SINCE=2026-11-12T03:30+05:00: a ticket this conductor has never
 * run is picked up only when the entry label was added to it at or after this
 * moment, so the board's stale Loop tickets stay where they are. A ticket with a
 * run on this machine resumes regardless. Null when unset (no cutoff); a value that
 * does not parse as a date is Infinity, which picks up nothing new — a typo narrows
 * rather than opens.
 */
export function pickupSince(): number | null {
  const raw = envOr('ONESHOT_PICKUP_SINCE').trim();
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : Infinity;
}

/**
 * ONESHOT_PICKUP_LABEL="Loop Server": a second label a ticket must carry, beside
 * the entry label, for this conductor to work it — the opt-in that keeps a
 * server off the rest of the board. Matched exactly, as GitLab names it. Null
 * when unset.
 */
export function pickupLabel(): string | null {
  return envOr('ONESHOT_PICKUP_LABEL').trim() || null;
}

/**
 * ONESHOT_HANDOFF_AT_MERGE=1: a run that reaches `merge` is finished there. The
 * open MR is the team's from then on — whether and when it merges is decided on
 * GitLab — so the run neither waits for the merge nor starts anything that
 * follows one, and its slot, database and worktree go to the next ticket.
 */
export function handoffAtMerge(): boolean { return envFlag('ONESHOT_HANDOFF_AT_MERGE'); }

/**
 * The conductor's own tick cadence — how often `src/index.ts` scans for
 * claimable tickets. Exported so anything that needs to describe its own
 * cadence as "the same as the tick loop" (e.g. the review-gate park state in
 * src/conductor/reviewgate.ts, which relies on being re-checked on the next
 * scan rather than running its own timer) points at the one number instead of
 * repeating it.
 */
export const TICK_MS = 60_000;

/**
 * How often `--follow` re-checks a single ticket while it sits parked at a
 * Review gate, waiting for `approved` or feedback in the Slack thread.
 *
 * Deliberately slower than TICK_MS. A parked run re-enters the pipeline on
 * every tick, and any phase that has NOT recorded a success is re-attempted
 * from scratch each time — a `skip`-on-fail phase like `recall` re-runs a full
 * model lap per tick, which at 60s costs a lap a minute for as long as a human
 * takes to reply. Three minutes keeps a reply picked up promptly while cutting
 * that waste threefold. It never stops on its own: only `approved` or feedback
 * moves the run on.
 */
export const FOLLOW_TICK_MS = 180_000;

/**
 * How often the `merge` phase re-asks whether a human has merged a
 * Review-labelled ticket's MR. Merging and deploying such a ticket is a
 * person's decision end to end — Oneshot opens the MR and then only watches —
 * so this is a slow, patient poll rather than the tick loop's cadence.
 */
export const MERGE_POLL_MS = 1_800_000;

/**
 * A dry run's own home, so DRY_RUN=1 cannot disturb the conductors doing real
 * work.
 *
 * Sharing state/ was the flaw: a dry run's rows sat in the same claim table and
 * the same port pool as everybody else's, so it hid tickets from the watcher and
 * held ports nothing was listening on, and its journals were what a resumed real
 * run read back. "Changes nothing" has to mean changes nothing HERE too, not
 * just nothing on GitLab.
 *
 * It is a whole shadow home rather than a bare directory because the guard hooks
 * have to agree. hooks/_common.cjs derives everything it reads from
 * `$ONESHOT_HOME` — state/ for the journals and the pause switches, config/ for
 * the branch policy, .env for the token — and deploy-guard refuses outright when
 * it cannot read the run journal. So state-dry/ carries its own state/ and
 * borrows the other two by symlink, and ONESHOT_HOME points at it: the hooks
 * then resolve the same configuration the conductor loaded and the same journals
 * the dry run is writing.
 */
function dryHome(): string {
  const home = join(ROOT, 'state-dry');
  mkdirSync(join(home, 'state'), { recursive: true });
  for (const shared of ['config', '.env']) {
    const link = join(home, shared);
    if (existsSync(link) || !existsSync(join(ROOT, shared))) continue;
    try {
      symlinkSync(join(ROOT, shared), link);
    } catch { /* another dry conductor got there first */ }
  }
  return home;
}

export const ONESHOT_HOME: string = DRY_RUN ? dryHome() : ROOT;

export const STATE = join(ONESHOT_HOME, 'state');
export const RUNS = join(STATE, 'runs');
export const MEMORY = join(STATE, 'memory');
export const PAUSE = join(STATE, 'PAUSE');
export const PAUSE_QUOTA = join(STATE, 'PAUSE-QUOTA');
export const PAUSE_NETWORK = join(STATE, 'PAUSE-NETWORK');
export const DB_PATH = join(STATE, 'oneshot.db');

/**
 * The clone of GITLAB_REPO_URL that per-ticket worktrees are cut from:
 * ONESHOT_<NAME>_WORK_REPO, else WORK_REPO, else ~/Documents/<name>.
 *
 * A plain WORK_REPO wins over the derived default like any other env var, so a
 * line left over from another project WOULD point the conductor at the wrong
 * clone — which is why boot and doctor refuse a WORK_REPO whose origin is not
 * GITLAB_REPO_URL (src/lib/repocheck.ts). That check, not an override rule, is
 * what keeps the URL the single source of truth. '' when nothing supplies a
 * path; boot refuses that too, before any git command could run in the cwd.
 */
export const WORK_REPO = TARGET.workRepo.path;
export const CONTEXT_REPO = expandPath(envOr('CONTEXT_REPO', '~/Documents/erp'));
// Skills, agents and rules are vendored into this repo under `context/` (a
// committed snapshot of the ERP context repo's `.claude`, which also stays in
// GitLab), so the loop is self-contained: a fresh clone carries them and
// claudedir composes `.claude` from links that resolve without a local ERP
// checkout. Override with ONESHOT_SKILLS_ROOT to point at a live `.claude`
// (e.g. `~/Documents/erp/.claude`) when a machine's interactive edits should
// win over the vendored copy.
export const SKILLS_ROOT = expandPath(envOr('ONESHOT_SKILLS_ROOT', join(ROOT, 'context')));
/**
 * Where leased worktrees live: ONESHOT_<NAME>_WT_ROOT, else WT_ROOT, else
 * ~/Documents/<name>-wt. Per project by default because worktrees are named by
 * ticket iid, so one root shared by two projects would collide issue 100 with
 * issue 100.
 */
export const WT_ROOT = TARGET.wtRoot.path;

function seedPath(): ResolvedPath {
  return resolvePath(process.env, {
    name: PROJECT_TARGET, envName: 'ONESHOT_SEED_FROM', fallback: '', root: ROOT,
  });
}

/**
 * The installed clone a leased worktree borrows node_modules, venv and
 * staticfiles from. Empty means seeding is switched off, which costs `npm ci`
 * minutes per worktree — so it stays a function with no default rather than
 * quietly becoming WORK_REPO.
 */
export function seedFrom(): string {
  return seedPath().path;
}

/**
 * Which variable supplied each project path — the scoped ONESHOT_<NAME>_<VAR>,
 * the plain one, or the default derived from GITLAB_REPO_URL — for doctor to
 * say, since a path nobody can trace to a line in .env is a path nobody fixes.
 */
export function pathSources(): Record<'WORK_REPO' | 'WT_ROOT' | 'ONESHOT_SEED_FROM', ResolvedPath> {
  return { WORK_REPO: TARGET.workRepo, WT_ROOT: TARGET.wtRoot, ONESHOT_SEED_FROM: seedPath() };
}

/**
 * The project, and the paths the conductor resolved for it, as a session's
 * environment — merged over BASE_ENV by the phase runner.
 *
 * A session's environment is an allowlist, and scripts/app.cjs inside one has
 * no conductor to inherit from: it loads ONESHOT_HOME/.env and resolves the
 * project again. Resolving is shared (repourl.cjs), but the INPUTS were not —
 * a GITLAB_REPO_URL exported in the shell, or a WORK_REPO that differs from
 * .env, reached the conductor and not the session, so the session's
 * `app.cjs ensure` could refuse with "GITLAB_REPO_URL is not set", or seed and
 * check out another project's clone. Handing over the resolved values makes the
 * session resolve exactly what the conductor did.
 *
 * Every other spelling that could outrank them — the scoped
 * ONESHOT_<NAME>_<VAR>, the ONELOOP_ forms, the legacy selectors the conductor
 * has already judged — is set to '' rather than left out: dotenv only fills a
 * key that is ABSENT, and repourl.cjs reads '' as unset. The seed is passed as
 * the conductor resolved it; '' (seeding off here) is what makes app.cjs fall
 * back to WORK_REPO, as it always has.
 *
 * ONESHOT_SKIP_REPO_CHECK is handed over the same way: '1' when the conductor
 * booted with it on, '' otherwise, both spellings. Exported only in the shell
 * it would otherwise let boot through while every session's `app.cjs ensure`
 * refused the same origin — and a line in ONESHOT_HOME/.env may not switch it
 * on or off behind the conductor's back.
 */
export function projectSessionEnv(): Record<string, string> {
  const { repo } = repoIdentity();
  if (!repo) return {};
  const env: Record<string, string> = {
    [REPO_URL_VAR]: repo.url,
    WORK_REPO,
    WT_ROOT,
    ONESHOT_SEED_FROM: seedFrom(),
    ONELOOP_SEED_FROM: '',
  };
  for (const v of ['WORK_REPO', 'WT_ROOT', 'ONESHOT_SEED_FROM']) {
    const scoped = scopedEnvName(v);
    if (scoped) for (const k of spellings(scoped)) env[k] = '';
  }
  for (const k of LEGACY_SELECTOR_KEYS) env[k] = '';
  for (const k of spellings(SKIP_REPO_CHECK_VAR)) env[k] = '';
  if (repoCheckOverride(process.env)) env[SKIP_REPO_CHECK_VAR] = '1';
  return env;
}

export function runDir(iid: number): string { return join(RUNS, String(iid)); }
export function artifactDir(iid: number): string { return join(runDir(iid), 'artifacts'); }

/**
 * Where `hooks/design-flow-guard.cjs` records that a ticket's design owes a
 * clickable prototype and a walkthrough, so `designDeliverableRefusal` can
 * refuse an answer that withdrew the claim after being refused for it.
 *
 * Deliberately NOT under `runDir(iid)`: `design` holds `writes: ['run',
 * 'artifacts']`, so a marker there would be inside the write scope of the
 * session it judges. `hooks/design-flow-guard.cjs` writes this exact path and
 * `hooks.test.ts` pins the two together.
 */
export function designFlowOwedFile(iid: number): string {
  return join(STATE, 'hook-state', 'design-flow-guard', `${iid}.owed`);
}

/**
 * The throwaway workstream-automation worktree a local-tests run checks out.
 * Never committed to, and removed when the run cleans up.
 */
export function localTestsWorktree(iid: number): string { return join(runDir(iid), 'wsa'); }

/**
 * The temporary spec, page-object and fixture changes the scope session made,
 * as a patch: the one copy of them that outlives the worktree, applied to a
 * fresh one for every run and attached to the plan note on the ticket.
 */
export function localTestsPatchFile(iid: number): string {
  return join(artifactDir(iid), 'local-tests', 'temporary-changes.patch');
}

/**
 * The conductor's Django port pool. A list, a range or both: `8000,8001,8002` (the desk
 * default) or `8100-8109` (a 10-slot server; webpack takes each +1000, 9100-9109).
 *
 * Validated against the other pools on first read, which is at boot (src/index.ts logs
 * the pool size before the first tick): two pools sharing a port — counting each Django
 * port's webpack twin — would let a run and the app pool or local tests bind the same
 * socket, which surfaces two minutes into a bring-up as an opaque bind error.
 */
export function portPool(env: Record<string, string | undefined> = process.env): number[] {
  const pool = parsePortList(readEnv(env, 'PORT_POOL', '8000,8001,8002'), 'PORT_POOL');
  validatePortPools(pool, env);
  return pool;
}

export function validatePortPools(pool: number[], env: Record<string, string | undefined> = process.env): void {
  const appPorts = parsePortList(readEnv(env, 'ONESHOT_APP_PORTS', '8010,8011,8012'), 'ONESHOT_APP_PORTS');
  const lt = [Number(readEnv(env, 'ONESHOT_LOCAL_TESTS_PORT', '8030')), Number(readEnv(env, 'ONESHOT_LOCAL_TESTS_FE_PORT', '9030'))]
    .filter((n) => Number.isInteger(n) && n > 0);
  const plus = (ports: number[]): number[] => ports.map((p) => p + 1000);
  assertDisjoint([
    { name: 'PORT_POOL (Django)', ports: pool },
    { name: 'PORT_POOL webpack (+1000)', ports: plus(pool) },
    { name: 'ONESHOT_APP_PORTS (Django)', ports: appPorts },
    { name: 'ONESHOT_APP_PORTS webpack (+1000)', ports: plus(appPorts) },
    { name: 'local tests (ONESHOT_LOCAL_TESTS_PORT/_FE_PORT)', ports: lt },
  ]);
}

// -------------------------------------------------------------- session env

/**
 * Credential variables that must NEVER reach a session.
 *
 * Deleted, not blanked: an EMPTY ANTHROPIC_API_KEY still occupies its slot in
 * Claude Code's credential precedence and still outranks subscription OAuth.
 */
const AUTH_VARS_NEVER_FORWARDED = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
] as const;

/**
 * The subset whose mere presence is a billing risk.
 *
 * ANTHROPIC_BASE_URL is deliberately NOT here. Claude Code sets it to the
 * canonical endpoint for its own process, so treating any value as a problem
 * fires on a completely healthy machine. It only matters when it points
 * somewhere other than Anthropic — that is a proxy, and worth saying so.
 */
const CREDENTIAL_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
] as const;

const CANONICAL_API_HOSTS = ['api.anthropic.com'];

/**
 * Identity variables the OAuth keychain lookup needs. Not secrets — without
 * them the macOS keychain cannot resolve the login and a subscription session
 * fails to authenticate at all.
 */
const IDENTITY_VARS = ['USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'XDG_RUNTIME_DIR'] as const;

function defaultSessionPath(): string {
  const parts = (process.env.PATH ?? '').split(':').filter(Boolean);
  const nodeDir = dirname(process.execPath);
  if (nodeDir && !parts.includes(nodeDir)) parts.unshift(nodeDir);
  for (const fallback of ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin']) {
    if (!parts.includes(fallback)) parts.push(fallback);
  }
  return parts.join(':');
}

const STRUCTURED_OUTPUT_RETRIES = 10;

function buildBaseEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: envOr('ONESHOT_SESSION_PATH', defaultSessionPath()),
    HOME: process.env.HOME ?? homedir(),
    LANG: 'en_US.UTF-8',
    ONESHOT_HOME,
  };

  // Committer identity travels in the environment rather than in a config file.
  // `git config user.name` inside a worktree writes the SHARED .git/config, so
  // several worktrees being created at once contend for one lock and most of
  // them lose. Nothing needs a file: git reads these four variables directly,
  // they are per-session by construction, and a worktree that is deleted takes
  // no configuration with it.
  const gitAuthor = envOr('ONESHOT_GIT_AUTHOR_NAME', 'Oneshot');
  const gitEmail = envOr('ONESHOT_GIT_AUTHOR_EMAIL');
  env.GIT_AUTHOR_NAME = gitAuthor;
  env.GIT_COMMITTER_NAME = gitAuthor;
  if (gitEmail) {
    env.GIT_AUTHOR_EMAIL = gitEmail;
    env.GIT_COMMITTER_EMAIL = gitEmail;
  }

  for (const v of IDENTITY_VARS) {
    const val = process.env[v];
    if (typeof val === 'string' && val !== '') env[v] = val;
  }

  // The 1M context window consumes purchased usage credits even when
  // subscription allowance remains — that is a real charge, unlike everything
  // else here.
  if (!envFlag('ONESHOT_ALLOW_1M_CONTEXT')) env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';

  // The SDK gives a session this many tries to return output that matches the
  // phase schema, then discards the whole lap. Its default of 5 threw away a
  // finished review that kept dropping one required field.
  env.MAX_STRUCTURED_OUTPUT_RETRIES = envOr('MAX_STRUCTURED_OUTPUT_RETRIES', String(STRUCTURED_OUTPUT_RETRIES));

  // Only for a headless box with no interactive login. Subscription credential.
  const oauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof oauth === 'string' && oauth.trim() !== '') env.CLAUDE_CODE_OAUTH_TOKEN = oauth;

  for (const v of AUTH_VARS_NEVER_FORWARDED) delete env[v];
  return env;
}

/**
 * The auth-and-identity half of the session environment.
 *
 * Telemetry is deliberately NOT merged here. otel.ts imports this module, so
 * calling into it during BASE_ENV's module-init would be an import cycle
 * evaluated at exactly the wrong moment. The phase runner composes the full
 * environment instead:
 *
 *   { ...BASE_ENV, ...otelBaseEnv(), ...otelSpawnEnv(identity), ...phaseVars }
 *
 * which also keeps this constant about one thing: keeping metered-billing
 * credentials out of sessions.
 */
export const BASE_ENV: Record<string, string> = buildBaseEnv();

export interface AuthReport {
  clean: boolean;
  credential: string;
  /** Would bill to an API key. Fails `doctor`. */
  problems: string[];
  /** Worth knowing, not a billing risk. Warns only. */
  notes: string[];
}

/**
 * Report which credential a session will actually use.
 *
 * Reports variable NAMES only, never values. `apiKeyHelper` is a NOTE rather
 * than a problem: phase sessions load `settingSources: ['project']` only
 * (src/conductor/phase.ts), so a helper configured at user level never runs for
 * one. It is still worth saying, because it does run for the operator's own
 * interactive sessions on the same machine — the thing this audit is really
 * about is nobody discovering a metered bill by accident.
 */
export function auditAuth(): AuthReport {
  const problems: string[] = [];
  const notes: string[] = [];

  for (const v of CREDENTIAL_VARS) {
    if (typeof process.env[v] === 'string' && process.env[v] !== '') {
      problems.push(
        `${v} is set in this shell. It is stripped from session env, so Oneshot is ` +
        'unaffected, but an interactive session on this machine may be billing to an API key.',
      );
    }
  }

  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  if (baseUrl) {
    try {
      const host = new URL(baseUrl).hostname;
      if (!CANONICAL_API_HOSTS.includes(host)) {
        notes.push(
          `ANTHROPIC_BASE_URL points at ${host}, not Anthropic. Sessions are routed ` +
          'through a proxy. It is stripped from session env, so Oneshot goes direct.',
        );
      }
    } catch {
      notes.push(`ANTHROPIC_BASE_URL is set but unparseable: ${baseUrl}`);
    }
  }

  const settingsPath = join(homedir(), '.claude', 'settings.json');
  if (existsSync(settingsPath)) {
    try {
      const s = JSON.parse(readFileSync(settingsPath, 'utf8')) as { apiKeyHelper?: unknown };
      if (s.apiKeyHelper) {
        notes.push(
          'apiKeyHelper is configured in ~/.claude/settings.json. Phase sessions load ' +
          'project settings only, so it does NOT run for them — but it does run for ' +
          'interactive sessions here, and its key outranks subscription OAuth.',
        );
      }
    } catch { /* unreadable settings is not an auth problem */ }
  }

  const credential = BASE_ENV.CLAUDE_CODE_OAUTH_TOKEN
    ? 'CLAUDE_CODE_OAUTH_TOKEN (subscription)'
    : 'keychain OAuth from `claude login` (subscription)';

  return { clean: problems.length === 0, credential, problems, notes };
}
