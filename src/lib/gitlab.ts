/**
 * GitLab REST helpers used by the conductor itself. Loop phase sessions talk to
 * GitLab through the MCP server instead (the local-tests scope session does
 * not: the conductor reads its ticket here and puts it in the prompt); this is
 * the code path, and it is the only one that performs label writes, merges and
 * promotions.
 *
 * Every call classifies its failure, because "the VPN is down" and "your token
 * is wrong" and "that issue does not exist" demand completely different
 * responses, and a caller that blurs them retries forever against a dead link.
 */
import { envOr, projectConfig, repoIdentity, DRY_RUN } from './config.js';
import type { GitlabRepo } from './repourl.cjs';
import { resolveToken, setupHint, type ResolvedToken } from './token.js';
import { log } from './log.js';
import type { MrDiscussion } from '../mrfeedback/types.js';

export type FailKind = 'ok' | 'network' | 'auth' | 'notfound' | 'server' | 'client';

export interface GitlabResult<T> {
  ok: boolean;
  kind: FailKind;
  status: number;
  data: T | null;
  error?: string;
}

/**
 * Every call this module makes is made as THIS DESK.
 *
 * The token comes from src/lib/token.ts, which prefers the operator's own
 * credential (~/.config/oneshot/gitlab-token, the keychain, or glab) over the
 * shared GITLAB_TOKEN in .env. That is what makes the conductor act as the person
 * whose machine it runs on rather than as whoever's token was pasted into the
 * repo — and it is why the assignee gate and the acting identity can no longer
 * disagree: they are now the same credential.
 *
 * GITLAB_READ_TOKEN still wins for reads when set, because a read-only PAT is a
 * sensible thing to scope down and it changes no identity: the writes that
 * attribute work are what matter. It does change VISIBILITY, which is the part
 * this reasoning originally missed — a read token with no membership on the
 * project reads an empty board rather than an error, and the desk then claims
 * nothing while looking healthy. checkReadAccess() below refuses to start on
 * exactly that.
 */
function token(): string {
  const read = envOr('GITLAB_READ_TOKEN');
  if (read) return read;
  const t = resolveToken();
  if (!t.token) throw new Error(`No GitLab token for this desk. ${setupHint()}`);
  return t.token;
}

/**
 * The read token (GITLAB_READ_TOKEN, else this desk's). Exported so the readiness guard, a child
 * process, asks as the same account every read here does. Throws like token().
 */
export function readToken(): string {
  return token();
}

function writeToken(): string {
  const t = resolveToken();
  if (!t.token) throw new Error(`No GitLab token for this desk. ${setupHint()}`);
  return t.token;
}

function base(): string { return projectConfig().gitlab.apiUrl; }

/** The project's numeric id once GitLab has told us, however we came to ask. */
let numericId: number | null = null;

/**
 * The `:id` every project endpoint takes: the URL-encoded path (`group%2Fproject`),
 * which GitLab accepts wherever it accepts the number. Using it means the project's
 * identity is exactly one fact — GITLAB_REPO_URL — with no numeric id configured
 * alongside it to go stale. The number, where something genuinely needs it, is
 * asked of GitLab: see resolvedProjectId().
 */
function projectSegment(): string { return encodeURIComponent(projectConfig().gitlab.project); }

/**
 * How this process addresses the project: by path until that is PROVEN not to
 * work, then by the numeric id GitLab gave us for the path we configured.
 *
 * Path is still the default and still the preferred form, for the reason the
 * comment above gives. The fallback exists because "GitLab accepts the path
 * wherever it accepts the number" is a statement about GitLab, and something in
 * front of a GitLab can make it false: a front end that decodes `%2F` into a
 * real slash leaves GitLab routing `/projects/group/project`, which matches no
 * route at all. Measured on gitlab.arbisoft.com, where every project call 404s
 * while the same call by id answers 200.
 */
let addressing: 'path' | number = 'path';

/** So the unresolvable case is explained once per process, not per call. */
let warnedUnresolvable = false;

function projectId(): string {
  return typeof addressing === 'number' ? String(addressing) : projectSegment();
}

const PROJECT_PREFIX = '/projects/';

/** Is this a project-scoped path addressed by the configured path? */
function addressedByPath(path: string): boolean {
  return addressing === 'path' && path.startsWith(`${PROJECT_PREFIX}${projectSegment()}`);
}

/** The same path, addressed by id. Only the project segment is touched. */
function readdressed(path: string, id: number): string {
  const seg = projectSegment();
  return `${PROJECT_PREFIX}${id}${path.slice(PROJECT_PREFIX.length + seg.length)}`;
}

/**
 * A 404 that means "no such ROUTE", not "no such resource".
 *
 * The distinction is the whole safety of the fallback. GitLab's API answers an
 * unmatched route with `{"error":"404 Not Found"}` and a routed-but-missing
 * resource with `{"message":"404 ... Not Found"}`. Retrying only the first
 * means a genuinely absent issue stays absent in one call instead of becoming
 * two calls and a misleading re-address.
 */
function isRouteMissing(res: GitlabResult<unknown>): boolean {
  return res.status === 404 && /"error"\s*:\s*"404 Not Found"/.test(res.error ?? '');
}

/**
 * The numeric id for the configured path, found WITHOUT addressing by path.
 *
 * Searches the projects this token can see and takes an EXACT
 * `path_with_namespace` match. Never a near match: addressing the wrong project
 * would claim tickets, push branches and merge on it, so no id at all is the
 * only safe answer to "I could not prove which project this is".
 */
async function idForConfiguredPath(): Promise<number | null> {
  const want = projectConfig().gitlab.project;
  const leaf = want.slice(want.lastIndexOf('/') + 1);
  const res = await request<Array<{ id: number; path_with_namespace: string }>>(
    'GET',
    `/projects?search=${encodeURIComponent(leaf)}&simple=true&membership=true&per_page=100`,
  );
  if (!res.ok || !Array.isArray(res.data)) return null;
  const exact = res.data.find((p) => p.path_with_namespace === want);
  return exact ? exact.id : null;
}

/**
 * Classify a failure. 5xx counts as "network" for circuit-breaker purposes:
 * GitLab answering 500, or a captive portal answering for it, means work
 * cannot proceed either way. 401/403 deliberately does NOT — the server
 * answered, so a bad token must not look like an outage.
 */
function classify(status: number): FailKind {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'notfound';
  if (status >= 500) return 'server';
  return 'client';
}

async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  useWriteToken = false,
): Promise<GitlabResult<T>> {
  const url = `${base()}${path}`;
  const controller = new AbortController();
  const killer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'PRIVATE-TOKEN': useWriteToken ? writeToken() : token(),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const kind = classify(res.status);
    if (kind !== 'ok') {
      const text = await res.text().catch(() => '');
      return { ok: false, kind, status: res.status, data: null, error: text.slice(0, 300) };
    }
    // A DELETE answers 204 with no body; res.json() on nothing throws and would
    // report a successful delete as a network failure.
    const text = await res.text();
    return { ok: true, kind: 'ok', status: res.status, data: (text ? JSON.parse(text) : null) as T };
  } catch (err) {
    // Timeout, DNS failure, connection refused — the VPN case.
    return {
      ok: false, kind: 'network', status: 0, data: null,
      error: (err as Error).message.slice(0, 300),
    };
  } finally {
    clearTimeout(killer);
  }
}

/**
 * One API call, re-addressed by id if and only if the path form is unroutable.
 *
 * At most one extra round trip per PROCESS: the first route-404 resolves the id
 * and every later call is addressed by it. Retrying a POST is safe here because
 * an unmatched route created nothing — the request never reached an endpoint.
 */
async function call<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  useWriteToken = false,
): Promise<GitlabResult<T>> {
  const first = await request<T>(method, path, body, useWriteToken);
  if (!isRouteMissing(first) || !addressedByPath(path)) return first;

  const id = await idForConfiguredPath();
  if (id === null) {
    // Said once, because the alternative is an operator staring at a 404 whose
    // real cause is two layers away: the path is unroutable AND no id could be
    // proven for it. Said once rather than per call so it is readable.
    if (!warnedUnresolvable) {
      warnedUnresolvable = true;
      log.warn(
        `GitLab did not route /projects/${projectSegment()}, and no project this token can see `
        + `has the exact path ${projectConfig().gitlab.project}. Every project call will fail `
        + 'until either the path form routes again or the token can see that project. Check '
        + 'GITLAB_REPO_URL against the project, and the token\'s access to it.',
      );
    }
    return first;
  }

  addressing = id;
  numericId = id;
  log.warn(
    `GitLab did not route /projects/${projectSegment()} — this instance decodes the escaped `
    + `slash, so the path matches no route. Addressing ${projectConfig().gitlab.project} by its `
    + `numeric id (${id}) for the rest of this process. The path form is the one that should `
    + 'work; this is a front-end problem worth fixing there.',
  );
  return request<T>(method, readdressed(path, id), body, useWriteToken);
}

export interface Issue {
  iid: number;
  title: string;
  description: string | null;
  labels: string[];
  assignees: Array<{ username: string }>;
  state: string;
  web_url: string;
  updated_at: string;
}

export function getIssue(iid: number): Promise<GitlabResult<Issue>> {
  return call<Issue>('GET', `/projects/${projectId()}/issues/${iid}`);
}

/**
 * Open a new issue on the same project and return it (its `iid` and `web_url`
 * are what a caller links back to). Used by the verify-case QA gate's
 * `pre-existing` route, which splits a failure QA judged not this change's into
 * its own tracked bug. `labels` are applied only if they exist on the project —
 * Oneshot never creates a label — so an unknown name is dropped by GitLab, not
 * created, exactly as `editIssueLabels` behaves.
 */
export async function createIssue(
  title: string, description: string, labels: string[] = [],
): Promise<GitlabResult<Issue>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would create issue "${title}"`, { labels });
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  const body: Record<string, string> = { title, description };
  const clean = labels.filter((l) => l !== '');
  if (clean.length) body.labels = clean.join(',');
  return call<Issue>('POST', `/projects/${projectId()}/issues`, body, true);
}

const ISSUES_PAGE = 100;

/**
 * Every open issue carrying the entry label, oldest-updated first (rough FIFO).
 *
 * All pages, not the first. A single page of 50 held the 50 STALEST tickets, and
 * the one a person had just answered — its comment is an update — was the newest
 * of 57 and never read: #8943, approved at 16:27, invisible for the rest of the
 * day. A failed page fails the whole read, so a half list is never mistaken for
 * the board.
 */
export async function issuesWithEntryLabel(): Promise<GitlabResult<Issue[]>> {
  const label = encodeURIComponent(projectConfig().labels.entry);
  const issues: Issue[] = [];
  for (let page = 1; ; page += 1) {
    const res = await call<Issue[]>(
      'GET',
      `/projects/${projectId()}/issues?state=opened&labels=${label}&per_page=${ISSUES_PAGE}&order_by=updated_at&sort=asc&page=${page}`,
    );
    if (!res.ok || !res.data) return { ...res, data: null };
    issues.push(...res.data);
    if (res.data.length < ISSUES_PAGE) return { ...res, data: issues };
  }
}

export interface ReadAccessCheck {
  /** False only when the read token provably cannot see this project's issues. */
  ok: boolean;
  /** Whether GITLAB_READ_TOKEN is set at all — nothing to check when it is not. */
  scoped: boolean;
  /** `group/project`, or '' when GITLAB_REPO_URL names none. */
  project: string;
  /**
   * GitLab refused the read token itself (401). Preflight advises differently:
   * access to the project cannot help a token GitLab no longer accepts.
   */
  rejected?: boolean;
  reason?: string;
}

/**
 * Verify that the token doing the READS can actually see this project's board.
 *
 * GITLAB_READ_TOKEN wins over the desk credential for every read. Scoping a
 * read PAT down is sensible; scoping it out of the project entirely is not, and
 * the two are indistinguishable from the conductor's side. GitLab answers a
 * list endpoint for a non-member with 200 and an EMPTY ARRAY — never 403 — so
 * `issuesWithEntryLabel()` comes back clean and empty, the watcher reports "no
 * tickets carry the entry label", and the desk claims nothing while the banner
 * prints the project and an identity resolved from a DIFFERENT token. Every
 * line of that is green. This is the check that tells the two apart.
 *
 * It asks the question the board asks — can this token list the project's
 * issues — rather than reading membership. `permissions.project_access` and
 * `group_access` are both null for tokens that read the issues perfectly well:
 * an admin or auditor, a member of a group the project is shared with, a
 * non-member on an internal project whose issues are public. Refusing those
 * would break desks that work. An empty answer is only damning when the desk
 * credential, asked the same question, sees issues the read token does not.
 *
 * A 404 or 403 to the read token's probe is fatal: GitLab reached, and that is
 * how it tells a non-member a private project is not there. A 401 is fatal for
 * the same reason — GitLab reached, and turned the token itself away as
 * revoked, expired or mistyped. Booting on one fails every board read, and the
 * only sign after boot is the watcher's scan error, which blames GITLAB_TOKEN:
 * the wrong variable. A network error, a 5xx or any other failure is not
 * fatal. The conductor already survives an offline laptop, and refusing to
 * boot because a VPN was down would trade a silent failure for a noisy one
 * that is just as wrong. Neither is a GITLAB_REPO_URL that names no project:
 * preflight already refuses on that, and asking `projectConfig().gitlab` for
 * one throws.
 *
 * Nothing the desk credential's probe answers is fatal — it is only the
 * yardstick for an empty answer — so every warning names whose probe failed.
 * A bare "(notfound, HTTP 404)" read the same for either probe, and a 404 to
 * the desk passed for the read token's own: the answer that, by the rule
 * above, refuses. `deskCredential` is resolveToken(), the chain writeToken()
 * authenticates the desk's probe with, asked first so a warning can say where
 * that credential lives, and so a desk with none is told so plainly rather
 * than "(network, HTTP 0)" — which is how call() reports writeToken() throwing.
 * Tests pass a desk with no credential through it, since no variable can
 * promise that on a machine with a token file or a keychain entry.
 */
export async function checkReadAccess(
  repo: GitlabRepo | null = repoIdentity().repo,
  deskCredential: () => ResolvedToken = resolveToken,
): Promise<ReadAccessCheck> {
  const project = repo?.project ?? '';
  const scoped = Boolean(envOr('GITLAB_READ_TOKEN'));
  if (!scoped) return { ok: true, scoped, project };
  if (!repo) return { ok: true, scoped, project, reason: 'not checked — GITLAB_REPO_URL names no project' };

  const probe = (useWriteToken: boolean): Promise<GitlabResult<unknown[]>> =>
    call<unknown[]>('GET', `/projects/${projectId()}/issues?per_page=1`, undefined, useWriteToken);
  const unverified = (why: string): ReadAccessCheck =>
    ({ ok: true, scoped, project, reason: `could not be verified: ${why}` });
  const failed = (res: GitlabResult<unknown>): string => `failed (${res.kind}, HTTP ${res.status})`;

  const read = await probe(false);
  if (read.status === 401) {
    return {
      ok: false,
      scoped,
      project,
      rejected: true,
      reason: 'GitLab rejected the token itself (HTTP 401): it is revoked, expired or mistyped',
    };
  }
  if (read.kind === 'notfound' || read.status === 403) {
    return { ok: false, scoped, project, reason: `GitLab answered HTTP ${read.status} to it` };
  }
  if (!read.ok) return unverified(`the probe made with GITLAB_READ_TOKEN ${failed(read)}`);
  if (read.data?.length) return { ok: true, scoped, project };

  // The read token listed nothing. From here only the desk is being asked, so
  // whatever goes wrong is the desk's, and the warning says so.
  const deskToken = deskCredential();
  if (!deskToken.token) {
    return unverified('this desk has no GitLab token of its own, so GITLAB_READ_TOKEN\'s empty answer '
      + 'could not be compared against one');
  }
  const desk = await probe(true);
  if (!desk.ok) {
    return unverified(`the probe made with the desk credential (${deskToken.where}) ${failed(desk)}, `
      + 'so GITLAB_READ_TOKEN\'s empty answer could not be compared against it');
  }
  if (desk.data?.length) {
    return {
      ok: false,
      scoped,
      project,
      reason: 'it lists no issues where the desk credential lists some, so every board read returns empty',
    };
  }
  return { ok: true, scoped, project };
}

/**
 * Issues carrying `label` (exact name) — or, given several, carrying ALL of
 * them — newest-updated first, one page of 100.
 *
 * Unlike issuesWithEntryLabel this takes the label and the state as arguments:
 * the local automation tests mode reads CLOSED tickets too (a merged ticket is
 * often closed by the time its tests run), and a caller can exclude a label
 * server-side with `not[labels]` so finished tickets never fill the page.
 * `state` defaults to 'all'. GitLab's `labels=` is an AND over a comma list, so
 * each name is encoded on its own and the commas are left as separators.
 */
export async function issuesWithLabel(
  label: string | readonly string[],
  opts: { state?: 'opened' | 'closed' | 'all'; notLabel?: string } = {},
): Promise<GitlabResult<Issue[]>> {
  const all = typeof label === 'string' ? [label] : label;
  const params = [`labels=${all.map((l) => encodeURIComponent(l)).join(',')}`, `state=${opts.state ?? 'all'}`];
  if (opts.notLabel) params.push(`not%5Blabels%5D=${encodeURIComponent(opts.notLabel)}`);
  params.push('per_page=100', 'order_by=updated_at', 'sort=desc');
  return call<Issue[]>('GET', `/projects/${projectId()}/issues?${params.join('&')}`);
}

export interface IssueNote {
  id: number;
  body: string;
  /** GitLab's own flag for a note it generated (a label swap, an assignment). */
  system?: boolean;
  /** Who typed it. Absent only when GitLab declines to name an author. */
  author?: { username?: string };
  /** ISO timestamp. The claim protocol (lib/claims.ts) ages claims by it. */
  created_at?: string;
}

/**
 * A ticket's comments, OLDEST FIRST — but only the NEWEST hundred of them.
 *
 * The ordering matters and the direction is a trap. Every caller keeps a
 * bounded tail (`.slice(-25)`, the close-note marker scan) on the assumption
 * that the tail is the recent end. `sort=asc` seems to buy that, but GitLab
 * caps `per_page` at 100 and this makes ONE request with no pagination, so on a
 * ticket with more than 100 comments `sort=asc` returns page one — the OLDEST
 * hundred — and the recent comments are never fetched at all. The research
 * phase would read the opening chatter and miss criteria amended last week, and
 * a just-posted close marker would fall outside the scanned set and be
 * re-posted on resume.
 *
 * So fetch newest-first to get the genuinely recent hundred, then reverse to
 * hand callers the oldest-first order their `.slice(-25)` expects.
 *
 * `system` is GitLab's own flag for a note it generated itself — a label
 * change, an assignment, a "marked this issue as related to" — as opposed to
 * one a person typed. Carried through (optional, since it is new and older
 * callers never asked for it) so a caller distinguishing human replies from
 * board noise — the review-gate poll in src/conductor/reviewgate.ts — does not
 * have to guess from body text alone.
 *
 * `author.username` is the field the review gate decides AUTHORISATION on: a
 * gate that reads its verdict out of ticket comments has to know who typed
 * one, and matching a display name would let two people who share a name sign
 * off for each other. Optional for the same reason `system` is — every older
 * caller reads only `body`.
 */
export async function issueNotes(
  iid: number,
): Promise<GitlabResult<IssueNote[]>> {
  const res = await call<IssueNote[]>(
    'GET',
    `/projects/${projectId()}/issues/${iid}/notes?per_page=100&order_by=created_at&sort=desc`,
  );
  if (res.ok && res.data) return { ...res, data: [...res.data].reverse() };
  return res;
}

export interface LabelEvent { action: string; created_at: string; label: { name: string } | null }

/** When `label` was last added, from a ticket's label history; null if the history never adds it. */
export function lastLabelAdd(events: LabelEvent[], label: string): number | null {
  const times = events
    .filter((e) => e.action === 'add' && e.label?.name === label)
    .map((e) => Date.parse(e.created_at))
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : null;
}

/**
 * When `label` was last added to the ticket. The history is read whole: a busy
 * ticket's latest add can sit past the first page, and an older add read as the
 * latest would make a freshly re-labelled ticket look stale.
 */
export async function labelAddedAt(iid: number, label: string): Promise<GitlabResult<number | null>> {
  const events: LabelEvent[] = [];
  for (let page = 1; ; page += 1) {
    const res = await call<LabelEvent[]>(
      'GET', `/projects/${projectId()}/issues/${iid}/resource_label_events?per_page=100&page=${page}`,
    );
    if (!res.ok || !res.data) return { ...res, data: null };
    events.push(...res.data);
    if (res.data.length < 100) return { ...res, data: lastLabelAdd(events, label) };
  }
}

let memberNames: string[] | null = null;

/**
 * Every member's username on the project, inherited members included. Read once
 * per process: membership changes far more slowly than a conductor restarts.
 * Empty when GitLab could not be read, and that answer is not kept.
 */
export async function projectMemberUsernames(): Promise<string[]> {
  if (memberNames) return memberNames;
  const names: string[] = [];
  for (let page = 1; ; page += 1) {
    const res = await call<Array<{ username: string }>>(
      'GET', `/projects/${projectId()}/members/all?per_page=100&page=${page}`,
    );
    if (!res.ok || !res.data) return [];
    names.push(...res.data.map((m) => m.username));
    if (res.data.length < 100) break;
  }
  memberNames = names;
  return names;
}

/**
 * One file somebody attached to a ticket, as raw bytes. `filename` is passed as
 * it appears in the markdown link — already URL-encoded — because that is the
 * path GitLab stored it under.
 */
export async function downloadUpload(
  secret: string, filename: string,
): Promise<GitlabResult<Buffer>> {
  const controller = new AbortController();
  const killer = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(`${base()}/projects/${projectId()}/uploads/${secret}/${filename}`, {
      headers: { 'PRIVATE-TOKEN': token() },
      signal: controller.signal,
    });
    const kind = classify(res.status);
    if (kind !== 'ok') {
      const text = await res.text().catch(() => '');
      return { ok: false, kind, status: res.status, data: null, error: text.slice(0, 300) };
    }
    return { ok: true, kind: 'ok', status: res.status, data: Buffer.from(await res.arrayBuffer()) };
  } catch (err) {
    return {
      ok: false, kind: 'network', status: 0, data: null,
      error: (err as Error).message.slice(0, 300),
    };
  } finally {
    clearTimeout(killer);
  }
}

/** Enough for any real ticket; only here so a misbehaving API cannot loop forever. */
const MAX_NOTE_PAGES = 50;

/**
 * EVERY comment on a ticket, oldest first — for the phases that read the ticket
 * as requirements. issueNotes()'s newest-hundred window is right for the claim
 * protocol, which looks for recent notes of its own, and wrong here: an
 * acceptance criterion amended in comment 3 of 140, or the link to a recording,
 * is exactly what a window drops without a trace.
 *
 * All or nothing. A page failing half-way returns the failure rather than the
 * pages already read, because a partial thread looks exactly like a whole one.
 */
export async function allIssueNotes(
  iid: number,
): Promise<GitlabResult<IssueNote[]>> {
  const all: IssueNote[] = [];
  for (let page = 1; page <= MAX_NOTE_PAGES; page++) {
    const res = await call<IssueNote[]>(
      'GET',
      `/projects/${projectId()}/issues/${iid}/notes?per_page=100&page=${page}&order_by=created_at&sort=asc`,
    );
    if (!res.ok || !res.data) return res;
    all.push(...res.data);
    if (res.data.length < 100) return { ...res, data: all };
  }
  log.warn(`#${iid}: notes exceed ${MAX_NOTE_PAGES * 100}; reading only the oldest ${all.length}`);
  return { ok: true, kind: 'ok', status: 200, data: all };
}

/**
 * One note, by id — not "the newest hundred and hope it's in there".
 *
 * issueNotes()'s window is exactly the trap its own comment names: a note
 * posted long enough ago falls out of it once a busy ticket accrues more than
 * a hundred comments after it, and a caller scanning that list for something
 * of its own reads "gone" and re-posts. The claim protocol hit this for real —
 * a `--follow` ticket's own claim note aged out from under it every tick once
 * the ticket passed a hundred comments, and it re-claimed itself over and over
 * (visibly, in the ticket's own thread) because the scan could no longer see
 * the note it was looking for. A direct lookup by id has no window to fall out
 * of: GitLab still has the note, this just asks for it by name instead of
 * finding it in a haystack sized by an unrelated caller's needs.
 */
export async function getIssueNote(
  iid: number, noteId: number,
): Promise<GitlabResult<IssueNote>> {
  return call<IssueNote>('GET', `/projects/${projectId()}/issues/${iid}/notes/${noteId}`);
}

/**
 * Remove one of our own notes. Only the claim protocol calls this, to take a
 * losing claim back off the ticket — GitLab lets the author delete a note, and
 * the write token is the author of every note this conductor posts.
 */
export async function deleteIssueNote(iid: number, noteId: number): Promise<GitlabResult<null>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would delete note ${noteId} on #${iid}`);
    return { ok: true, kind: 'ok', status: 204, data: null };
  }
  return call<null>('DELETE', `/projects/${projectId()}/issues/${iid}/notes/${noteId}`, undefined, true);
}

export async function addIssueNote(
  iid: number, body: string,
): Promise<GitlabResult<{ id: number }>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would add note to #${iid}`, { chars: body.length });
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  return call<{ id: number }>(
    'POST', `/projects/${projectId()}/issues/${iid}/notes`, { body }, true,
  );
}

export interface Upload {
  url: string;
  markdown: string;
  full_path?: string;
}

/**
 * Attach a file to the project and get back the markdown that renders it.
 *
 * Multipart, so it cannot go through call() — and deliberately so: the JSON
 * helper sets its own Content-Type, while a multipart body needs fetch to
 * generate the boundary, which it only does when the header is ABSENT.
 *
 * The returned `markdown` is project-scoped: it renders in a note on this
 * project's issues or merge requests and nowhere else, which is exactly the
 * scope Oneshot posts into.
 */
export async function uploadFile(
  filename: string, content: Buffer | string, mime = 'application/octet-stream',
): Promise<GitlabResult<Upload>> {
  if (DRY_RUN) {
    log.warn('[dry-run] would upload', { filename, bytes: content.length });
    return {
      ok: true, kind: 'ok', status: 200,
      data: { url: '', markdown: `_(dry-run: ${filename} not uploaded)_` },
    };
  }
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), filename);

  const controller = new AbortController();
  const killer = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(`${base()}/projects/${projectId()}/uploads`, {
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': writeToken() },
      body: form,
      signal: controller.signal,
    });
    const kind = classify(res.status);
    if (kind !== 'ok') {
      const text = await res.text().catch(() => '');
      return { ok: false, kind, status: res.status, data: null, error: text.slice(0, 300) };
    }
    return { ok: true, kind: 'ok', status: res.status, data: (await res.json()) as Upload };
  } catch (err) {
    return {
      ok: false, kind: 'network', status: 0, data: null,
      error: (err as Error).message.slice(0, 300),
    };
  } finally {
    clearTimeout(killer);
  }
}

/**
 * Swap the ticket's Oneshot label, preserving every other label.
 *
 * GitLab's `labels` field is a full replacement, so anything not carried
 * through here is silently dropped — which is exactly how a board loses its
 * Minor/Major/AI markers. Callers pass what to remove and what to add; the
 * rest of the array is copied unchanged.
 */
export async function swapLabel(
  iid: number,
  remove: string[],
  add: string[],
): Promise<GitlabResult<Issue>> {
  const current = await getIssue(iid);
  if (!current.ok || !current.data) return current;

  const removeSet = new Set(remove);
  const next = current.data.labels.filter((l) => !removeSet.has(l));
  for (const l of add) if (!next.includes(l)) next.push(l);

  if (DRY_RUN) {
    log.warn(`[dry-run] would set labels on #${iid}`, { from: current.data.labels, to: next });
    return { ok: true, kind: 'ok', status: 200, data: current.data };
  }
  return call<Issue>(
    'PUT', `/projects/${projectId()}/issues/${iid}`, { labels: next.join(',') }, true,
  );
}

/**
 * Add and remove labels in ONE server-side step: PUT /projects/:id/issues/:iid with
 * `add_labels` / `remove_labels` (comma-joined). Unlike swapLabel (GET, then a full `labels` PUT),
 * a label a human changes between the two calls cannot be lost. Idempotent: adding a present label
 * or removing an absent one is a no-op. DRY_RUN logs `[dry-run] would edit labels on #<iid>` and
 * returns ok without a call. Uses writeToken(), like swapLabel.
 *
 * A change with nothing in it makes no call at all: a write that changes
 * nothing is still a write made as this desk.
 */
export async function editIssueLabels(
  iid: number,
  change: { add?: string[]; remove?: string[] },
): Promise<GitlabResult<Issue>> {
  const add = (change.add ?? []).filter((l) => l !== '');
  const remove = (change.remove ?? []).filter((l) => l !== '');
  if (DRY_RUN) {
    log.warn(`[dry-run] would edit labels on #${iid}`, { add, remove });
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  if (add.length === 0 && remove.length === 0) return { ok: true, kind: 'ok', status: 200, data: null };
  const body: Record<string, string> = {};
  if (add.length) body.add_labels = add.join(',');
  if (remove.length) body.remove_labels = remove.join(',');
  return call<Issue>('PUT', `/projects/${projectId()}/issues/${iid}`, body, true);
}

export interface Label { name: string }

/** Enough for any real project (2,000 labels); only here so a misbehaving API cannot loop forever. */
const MAX_LABEL_PAGES = 20;

/**
 * Every label defined on the project.
 *
 * Oneshot never creates a label, and every label check it performs is by NAME
 * against whatever the ticket carries — so a name that is misspelled, renamed
 * on the board, or never created simply never matches. Nothing raises: a swap
 * writes a label the board does not show, and a `labelSkills` pair silently
 * stops routing. This is the one call that can turn that into a sentence.
 *
 * Every page of them, a hundred at a time until a short page. GitLab caps
 * `per_page` at 100, and arbisoft/erp carries over 300 labels, so the first
 * page alone reported labels that exist — the local-tests ones among them — as
 * missing. All or nothing, like allIssueNotes: a list read half-way makes
 * every label on the unread pages look absent, which is the false alarm this
 * fixes.
 */
export async function listLabels(): Promise<GitlabResult<Label[]>> {
  const all: Label[] = [];
  for (let page = 1; page <= MAX_LABEL_PAGES; page++) {
    const res = await call<Label[]>('GET', `/projects/${projectId()}/labels?per_page=100&page=${page}`);
    if (!res.ok || !res.data) return res;
    all.push(...res.data);
    if (res.data.length < 100) return { ...res, data: all };
  }
  log.warn(`project labels exceed ${MAX_LABEL_PAGES * 100}; checked only the first ${all.length}`);
  return { ok: true, kind: 'ok', status: 200, data: all };
}

export interface Branch { name: string; protected: boolean; commit: { id: string } }

export function getBranch(name: string): Promise<GitlabResult<Branch>> {
  return call<Branch>(
    'GET', `/projects/${projectId()}/repository/branches/${encodeURIComponent(name)}`,
  );
}

// ------------------------------------------------------------ merge requests

export type MergeState = 'opened' | 'closed' | 'locked' | 'merged';

/**
 * GitLab 15.6+. Older instances omit the field entirely, which is why every
 * caller must be able to fall back to `merge_status` + `has_conflicts`, and why
 * the union stays open: a status this code has never seen must survive the
 * round-trip so the caller can echo it rather than silently treat it as
 * mergeable.
 */
export type DetailedMergeStatus =
  | 'mergeable' | 'unchecked' | 'checking' | 'preparing' | 'approvals_syncing'
  | 'ci_must_pass' | 'ci_still_running' | 'conflict' | 'need_rebase'
  | 'discussions_not_resolved' | 'draft_status' | 'not_open' | 'not_approved'
  | 'requested_changes' | 'blocked_status' | 'broken_status' | 'commits_status'
  | 'status_checks_must_pass' | 'jira_association_missing'
  | 'security_policy_violations' | 'locked_paths' | 'locked_lfs_files'
  | (string & {});

export interface MergeRequest {
  iid: number;
  id: number;
  project_id: number;
  state: MergeState;
  title: string;
  description: string | null;
  web_url: string;
  source_branch: string;
  target_branch: string;
  /** Head of the source branch as GitLab last saw it — the accept guard. */
  sha: string | null;
  merge_commit_sha: string | null;
  squash_commit_sha: string | null;
  merge_status: 'can_be_merged' | 'cannot_be_merged' | 'unchecked' | 'checking'
    | 'cannot_be_merged_recheck';
  detailed_merge_status?: DetailedMergeStatus;
  has_conflicts: boolean;
  merge_error: string | null;
  draft: boolean;
  squash: boolean;
  blocking_discussions_resolved: boolean;
  /** Only present with include_rebase_in_progress=true. */
  rebase_in_progress?: boolean;
  head_pipeline?: { id: number; status: string; web_url: string } | null;
  diverged_commits_count?: number;
  /** The three shas a diff-line comment is positioned against. Absent on the list endpoint. */
  diff_refs?: { base_sha: string; head_sha: string; start_sha: string } | null;
}

export interface ProjectSettings {
  merge_method: 'merge' | 'rebase_merge' | 'ff';
  squash_option: 'never' | 'always' | 'default_on' | 'default_off';
  only_allow_merge_if_pipeline_succeeds: boolean;
  only_allow_merge_if_all_discussions_are_resolved: boolean;
  allow_merge_on_skipped_pipeline: boolean;
  merge_requests_enabled: boolean;
}

/**
 * One merge request, in full.
 *
 * `include_rebase_in_progress` costs a Gitaly round-trip, so it is opt-in and
 * asked for only while a rebase is actually being waited on.
 */
export function getMergeRequest(
  mrIid: number,
  opts: { rebaseProgress?: boolean; divergedCount?: boolean } = {},
): Promise<GitlabResult<MergeRequest>> {
  const params: string[] = [];
  if (opts.rebaseProgress) params.push('include_rebase_in_progress=true');
  if (opts.divergedCount) params.push('include_diverged_commits_count=true');
  const q = params.length ? `?${params.join('&')}` : '';
  return call<MergeRequest>('GET', `/projects/${projectId()}/merge_requests/${mrIid}${q}`);
}

/**
 * Discover merge requests by branch, newest-updated first.
 *
 * The list endpoint omits merge_status, detailed_merge_status and diff_refs, so
 * this answers "which iid" and nothing else — read the iid back through
 * getMergeRequest() before deciding anything about mergeability.
 */
export function findMergeRequests(q: {
  sourceBranch?: string;
  targetBranch?: string;
  state?: 'opened' | 'merged' | 'closed' | 'all';
}): Promise<GitlabResult<MergeRequest[]>> {
  const params = ['order_by=updated_at', 'sort=desc', 'per_page=20',
    `state=${q.state ?? 'opened'}`];
  if (q.sourceBranch) params.push(`source_branch=${encodeURIComponent(q.sourceBranch)}`);
  if (q.targetBranch) params.push(`target_branch=${encodeURIComponent(q.targetBranch)}`);
  return call<MergeRequest[]>(
    'GET', `/projects/${projectId()}/merge_requests?${params.join('&')}`,
  );
}

/** One page (100) of an MR's discussions — the merge block message and the review-feedback loop read it. */
export function mrDiscussions(mrIid: number): Promise<GitlabResult<MrDiscussion[]>> {
  return call<MrDiscussion[]>('GET', `/projects/${projectId()}/merge_requests/${mrIid}/discussions?per_page=100`);
}

let selfName: string | null = null;

/**
 * The username the WRITE token acts as — the account every note this process
 * posts is authored by. Null when GitLab would not say; a failure is not
 * remembered, so the next caller asks again.
 */
export async function currentUsername(): Promise<string | null> {
  if (selfName) return selfName;
  const res = await call<{ username?: string }>('GET', '/user', undefined, true);
  if (res.ok && res.data?.username) selfName = res.data.username;
  return selfName;
}

/** Enough for any real review (2,000 threads); only here so a misbehaving API cannot loop forever. */
const MAX_DISCUSSION_PAGES = 20;

/**
 * Every discussion on a merge request, a hundred a page until a short page.
 *
 * All or nothing, like mergeRequestDiffs: the review loop and the merge gate
 * both decide from which threads are still open, and a list read half-way looks
 * exactly like an MR with fewer open threads. An MR that somehow outgrows
 * MAX_DISCUSSION_PAGES is reported as a failure rather than as its first pages.
 */
export async function allMrDiscussions(mrIid: number): Promise<GitlabResult<MrDiscussion[]>> {
  const all: MrDiscussion[] = [];
  for (let page = 1; page <= MAX_DISCUSSION_PAGES; page++) {
    const res = await call<MrDiscussion[]>(
      'GET', `/projects/${projectId()}/merge_requests/${mrIid}/discussions?per_page=100&page=${page}`,
    );
    if (!res.ok || !res.data) return { ...res, data: null };
    all.push(...res.data);
    if (res.data.length < 100) return { ...res, data: all };
  }
  return {
    ok: false, kind: 'client', status: 0, data: null,
    error: `!${mrIid} has more than ${MAX_DISCUSSION_PAGES * 100} discussions — refusing to decide from a partial list`,
  };
}

/** One changed file of a merge request, as GET …/merge_requests/:iid/diffs returns it. */
export interface MrDiff {
  old_path: string;
  new_path: string;
  /** Unified diff text. Empty when GitLab withheld it (`too_large`, `collapsed`) or nothing but the mode changed. */
  diff: string;
  new_file: boolean;
  renamed_file: boolean;
  deleted_file: boolean;
  /** A file the project marks as generated (`gitlab-generated` in .gitattributes). Absent on older instances. */
  generated_file?: boolean | null;
  too_large?: boolean | null;
  collapsed?: boolean | null;
}

/** Enough for any real fix (3,000 files); only here so a misbehaving API cannot loop forever. */
const MAX_DIFF_PAGES = 30;

/**
 * Every changed file of one merge request, with its diff: GET …/diffs (GitLab
 * 15.7+), a hundred files a page, until a short page.
 *
 * All or nothing, like allIssueNotes: a change read half-way looks exactly like
 * a smaller change, and test cases written from it would silently miss whatever
 * the missing pages held. `complete` is false only when MAX_DIFF_PAGES ran out,
 * which the caller says out loud rather than hides.
 */
export async function mergeRequestDiffs(
  mrIid: number,
): Promise<GitlabResult<{ files: MrDiff[]; complete: boolean }>> {
  const files: MrDiff[] = [];
  for (let page = 1; page <= MAX_DIFF_PAGES; page++) {
    const res = await call<MrDiff[]>(
      'GET', `/projects/${projectId()}/merge_requests/${mrIid}/diffs?per_page=100&page=${page}`,
    );
    if (!res.ok || !res.data) return { ...res, data: null };
    files.push(...res.data);
    if (res.data.length < 100) return { ...res, data: { files, complete: true } };
  }
  log.warn(`!${mrIid}: more than ${MAX_DIFF_PAGES * 100} changed files; reading only the first ${files.length}`);
  return { ok: true, kind: 'ok', status: 200, data: { files, complete: false } };
}

/** What a comparison actually tells us, with the payload that can be megabytes left behind. */
export interface RefComparison {
  /** Commits present in `to` and absent from `from`. Zero means fully contained. */
  commits: number;
  /** Short shas, capped — enough to name the work, never enough to bloat a log. */
  shas: string[];
  sameRef: boolean;
}

const COMPARE_SHAS_KEPT = 10;

/**
 * Containment test between two refs.
 *
 * `compareRefs(to, from)` returning zero commits means `to` already contains
 * every commit of `from`, which is the correct promotion skip: it stays true
 * when the target is legitimately AHEAD of the source, where sha equality would
 * wrongly report work to promote and open an empty MR on every run.
 *
 * The response's `diffs` array is deliberately dropped rather than trimmed — it
 * carries full patch text for every changed file and has no business in an
 * artifact or a log line.
 */
export async function compareRefs(
  from: string, to: string, straight = true,
): Promise<GitlabResult<RefComparison>> {
  const res = await call<{
    commits?: Array<{ id: string }>;
    compare_same_ref?: boolean;
  }>(
    'GET',
    `/projects/${projectId()}/repository/compare` +
    `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&straight=${straight}`,
  );
  if (!res.ok || !res.data) return { ...res, data: null };
  const commits = res.data.commits ?? [];
  return {
    ...res,
    data: {
      commits: commits.length,
      shas: commits.slice(0, COMPARE_SHAS_KEPT).map((c) => c.id.slice(0, 8)),
      sameRef: res.data.compare_same_ref === true,
    },
  };
}

/**
 * The project's merge policy.
 *
 * Deliberately not folded into ping(): ping is the circuit breaker's probe and
 * has to stay the cheapest, dumbest call in the file.
 */
export function projectSettings(): Promise<GitlabResult<ProjectSettings>> {
  return call<ProjectSettings>('GET', `/projects/${projectId()}`);
}

/** Named failures for a BLOCKED message. Never called from a poll loop. */
export function failedJobs(pipelineId: number): Promise<GitlabResult<Array<{
  id: number; name: string; stage: string; web_url: string;
}>>> {
  return call(
    'GET',
    `/projects/${projectId()}/pipelines/${pipelineId}/jobs?scope%5B%5D=failed&per_page=20`,
  );
}

/**
 * Merge one merge request.
 *
 * `sha` is optional to GitLab and mandatory here: it pins the merge to the head
 * this caller actually evaluated, so a branch that moved under us fails loudly
 * with a 409 instead of quietly merging code nobody looked at.
 *
 * `merge_when_pipeline_succeeds` is deliberately not exposed. It returns 200
 * immediately with the MR still open, which would let the pipeline report a
 * merge that has not happened and deploy a base branch without the change in it.
 */
export async function acceptMergeRequest(mrIid: number, opts: {
  sha: string;
  squash: boolean;
  removeSourceBranch?: boolean;
  mergeCommitMessage?: string;
  squashCommitMessage?: string;
}): Promise<GitlabResult<MergeRequest>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would merge !${mrIid}`, { sha: opts.sha.slice(0, 8), squash: opts.squash });
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  return call<MergeRequest>('PUT', `/projects/${projectId()}/merge_requests/${mrIid}/merge`, {
    sha: opts.sha,
    squash: opts.squash,
    should_remove_source_branch: opts.removeSourceBranch === true,
    ...(opts.mergeCommitMessage ? { merge_commit_message: opts.mergeCommitMessage } : {}),
    ...(opts.squashCommitMessage ? { squash_commit_message: opts.squashCommitMessage } : {}),
  }, true);
}

/** Returns 202 and rebases asynchronously — poll rebase_in_progress, never re-issue. */
export async function rebaseMergeRequest(
  mrIid: number, skipCi = false,
): Promise<GitlabResult<{ rebase_in_progress: boolean }>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would rebase !${mrIid}`);
    return { ok: true, kind: 'ok', status: 202, data: null };
  }
  return call<{ rebase_in_progress: boolean }>(
    'PUT',
    `/projects/${projectId()}/merge_requests/${mrIid}/rebase${skipCi ? '?skip_ci=true' : ''}`,
    undefined,
    true,
  );
}

export async function createMergeRequest(opts: {
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
  removeSourceBranch?: boolean;
  labels?: string[];
}): Promise<GitlabResult<MergeRequest>> {
  if (DRY_RUN) {
    log.warn('[dry-run] would open a merge request', {
      from: opts.sourceBranch, to: opts.targetBranch, title: opts.title,
    });
    return { ok: true, kind: 'ok', status: 201, data: null };
  }
  return call<MergeRequest>('POST', `/projects/${projectId()}/merge_requests`, {
    source_branch: opts.sourceBranch,
    target_branch: opts.targetBranch,
    title: opts.title,
    description: opts.description,
    remove_source_branch: opts.removeSourceBranch === true,
    ...(opts.labels?.length ? { labels: opts.labels.join(',') } : {}),
  }, true);
}

export async function updateMergeRequest(mrIid: number, patch: {
  title?: string;
  description?: string;
  targetBranch?: string;
  stateEvent?: 'close' | 'reopen';
}): Promise<GitlabResult<MergeRequest>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would update !${mrIid}`, { fields: Object.keys(patch) });
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  return call<MergeRequest>('PUT', `/projects/${projectId()}/merge_requests/${mrIid}`, {
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(patch.description === undefined ? {} : { description: patch.description }),
    ...(patch.targetBranch === undefined ? {} : { target_branch: patch.targetBranch }),
    ...(patch.stateEvent === undefined ? {} : { state_event: patch.stateEvent }),
  }, true);
}

export async function addMergeRequestNote(
  mrIid: number, body: string,
): Promise<GitlabResult<{ id: number }>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would add note to !${mrIid}`, { chars: body.length });
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  return call<{ id: number }>(
    'POST', `/projects/${projectId()}/merge_requests/${mrIid}/notes`, { body }, true,
  );
}

/** Reply inside one MR thread. Only the review-feedback loop (src/mrfeedback) posts these. */
export async function replyToMrDiscussion(
  mrIid: number, discussionId: string, body: string,
): Promise<GitlabResult<{ id: number }>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would reply on !${mrIid} thread ${discussionId}`, { chars: body.length });
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  return call<{ id: number }>(
    'POST',
    `/projects/${projectId()}/merge_requests/${mrIid}/discussions/${encodeURIComponent(discussionId)}/notes`,
    { body }, true,
  );
}

export async function resolveMrDiscussion(
  mrIid: number, discussionId: string,
): Promise<GitlabResult<unknown>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would resolve !${mrIid} thread ${discussionId}`);
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  return call<unknown>(
    'PUT',
    `/projects/${projectId()}/merge_requests/${mrIid}/discussions/${encodeURIComponent(discussionId)}?resolved=true`,
    undefined, true,
  );
}

/** Where on the diff a new discussion sits. `oldLine` only for a line the change did not touch. */
export interface MrDiffPosition {
  baseSha: string;
  startSha: string;
  headSha: string;
  oldPath: string;
  newPath: string;
  newLine: number;
  oldLine?: number;
}

/**
 * Open a resolvable discussion on a merge request — on a diff line when
 * `position` is given, on the MR as a whole otherwise. Only the code-review
 * loop (src/review) opens these; a person's threads are answered through
 * src/mrfeedback and never created here.
 */
export async function createMrDiscussion(
  mrIid: number, body: string, position?: MrDiffPosition,
): Promise<GitlabResult<{ id: string; notes: Array<{ id: number }> }>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would open a discussion on !${mrIid}`, { chars: body.length, positioned: Boolean(position) });
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  return call<{ id: string; notes: Array<{ id: number }> }>(
    'POST', `/projects/${projectId()}/merge_requests/${mrIid}/discussions`,
    {
      body,
      ...(position ? {
        position: {
          position_type: 'text',
          base_sha: position.baseSha,
          start_sha: position.startSha,
          head_sha: position.headSha,
          old_path: position.oldPath,
          new_path: position.newPath,
          new_line: position.newLine,
          ...(position.oldLine === undefined ? {} : { old_line: position.oldLine }),
        },
      } : {}),
    },
    true,
  );
}

/** Resolve or reopen one MR thread. */
export async function setMrDiscussionResolved(
  mrIid: number, discussionId: string, resolved: boolean,
): Promise<GitlabResult<unknown>> {
  if (DRY_RUN) {
    log.warn(`[dry-run] would ${resolved ? 'resolve' : 'reopen'} !${mrIid} thread ${discussionId}`);
    return { ok: true, kind: 'ok', status: 200, data: null };
  }
  return call<unknown>(
    'PUT',
    `/projects/${projectId()}/merge_requests/${mrIid}/discussions/${encodeURIComponent(discussionId)}?resolved=${resolved}`,
    undefined, true,
  );
}

/**
 * Why a merge write was refused, at the resolution a caller can act on.
 *
 * A sibling of classify() rather than an extension of FailKind: the
 * reachability breaker decides "is the VPN down" from `network`/`server`, so a
 * merge-specific kind leaking into FailKind would let a refused merge trip the
 * network breaker. And classify() calls 405, 406, 409 and 422 all `client`,
 * which is the one distinction that matters here — "your sha is stale, re-read
 * and retry" and "this thing has conflicts" demand opposite responses.
 */
export type MergeRefusal =
  | 'sha-stale'
  | 'not-mergeable'
  | 'squash-policy'
  | 'rebase-running'
  | 'duplicate-mr'
  | 'auth'
  | 'network'
  | 'other';

export function mergeRefusal(res: GitlabResult<unknown>): MergeRefusal {
  if (res.kind === 'auth') return 'auth';
  if (res.kind === 'network' || res.kind === 'server') return 'network';
  const body = (res.error ?? '').toLowerCase();
  if (res.status === 409 && /already exists/.test(body)) return 'duplicate-mr';
  if (res.status === 409 && /rebase/.test(body)) return 'rebase-running';
  if (res.status === 409) return 'sha-stale';
  if (res.status === 422 && /squash/.test(body)) return 'squash-policy';
  if (res.status === 405 || res.status === 406) return 'not-mergeable';
  return 'other';
}

function remember(res: GitlabResult<{ id: number }>): void {
  if (res.ok && typeof res.data?.id === 'number') numericId = res.data.id;
}

/** Cheapest possible authenticated call — the reachability probe. */
export async function ping(): Promise<GitlabResult<{ id: number }>> {
  const res = await call<{ id: number }>('GET', `/projects/${projectId()}?statistics=false`);
  // The probe already carries the numeric id, so the first healthy tick
  // answers resolvedProjectId() for free.
  remember(res);
  return res;
}

/**
 * The project's NUMERIC id, asked of GitLab once and then remembered; null when
 * GitLab could not be asked.
 *
 * Only for what the API cannot do with a path: recognising this project's own
 * `/-/project/<id>/uploads/…` links in a ticket (src/lib/ticketdocs.ts). It is
 * deliberately not configuration — a configured id is a second statement of the
 * project's identity, and the one that silently goes stale when the first moves.
 * A failure is not remembered, so the next caller asks again.
 */
export async function resolvedProjectId(): Promise<number | null> {
  if (numericId === null) remember(await ping());
  return numericId;
}

/**
 * The numeric id if GitLab has already told us, without asking it now.
 *
 * For callers that cannot await — building the env of a child process, for
 * one. `null` means nobody has asked yet, not that the project has no id, so a
 * caller treats it as "no id to pass" and never as an error. The conductor's
 * reachability probe calls ping() long before any phase starts, so on a running
 * conductor this is populated.
 */
export function knownProjectId(): number | null {
  return numericId;
}

/** The project's web URL, scheme and any explicit port included, as GITLAB_REPO_URL gives them. */
export function projectUrl(): string {
  return projectConfig().gitlab.webUrl;
}

export function issueUrl(iid: number): string {
  return `${projectUrl()}/-/issues/${iid}`;
}

export function mergeRequestUrl(mrIid: number): string {
  return `${projectUrl()}/-/merge_requests/${mrIid}`;
}
