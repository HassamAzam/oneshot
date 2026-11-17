/**
 * The needs-action channel: one Slack message per ticket, posted only when a
 * run stops at a gate a person must answer, @mentioning that person.
 *
 * Quiet by construction. A ticket's first gate posts the one channel message;
 * every later gate on the same ticket is a reply in its thread, which notifies
 * the person it mentions without adding to the channel. Each gate of a run is
 * told once — a re-park never posts, and neither does a restart — and a stop
 * that needs nobody (a retry, a quota wait) posts nothing.
 *
 * Who: dev gates go to the ticket's assignees; QA gates go to the people named
 * by its `<Name> testing` labels, falling back to the assignees. A name that
 * matches no one, or several people, is written out rather than mentioned:
 * pinging the wrong person is worse than pinging nobody.
 *
 * Off unless SLACK_BOT_TOKEN and ONESHOT_ACTION_CHANNEL are both set, and never
 * throws: a missed message must not change how a run ends.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT, STATE, envOr } from './config.js';
import { getIssue, projectMemberUsernames } from './gitlab.js';
import { log } from './log.js';
import { postTo } from './slack.js';

export type ActionRole = 'dev' | 'qa';
export interface Gate { key: string; label: string; role: ActionRole }

/**
 * The gate a stop is waiting at, or null when the stop needs nobody. Matched on
 * the park reasons runner.ts writes; a park that is only waiting for the next
 * check, or for quota, is not a gate.
 */
export function gateForStop(status: 'parked' | 'blocked' | 'handoff', reason: string): Gate | null {
  if (status === 'handoff') return { key: 'merge', label: 'MR ready to review and merge', role: 'dev' };
  if (status === 'blocked') return { key: 'blocked', label: 'Blocked', role: 'dev' };
  if (/retrying on the next check/.test(reason)) return null;
  if (/awaiting plan approval/.test(reason)) return { key: 'plan', label: 'Plan approval', role: 'dev' };
  if (/awaiting design approval/.test(reason)) return { key: 'design', label: 'Design approval', role: 'dev' };
  if (/awaiting test-case approval/.test(reason)) return { key: 'testcases', label: 'Test-case approval', role: 'qa' };
  if (/awaiting Not a Bug confirmation/.test(reason)) return { key: 'not-a-bug', label: 'Not a Bug confirmation', role: 'qa' };
  if (/awaiting a QA decision/.test(reason)) return { key: 'verify', label: 'QA decision on failing cases', role: 'qa' };
  if (/^review: /.test(reason)) return { key: 'review', label: 'Review threads need a person', role: 'dev' };
  return null;
}

/** Labels that end in "testing" but name a kind of testing, not a tester. */
const NOT_PEOPLE = new Set(['automation', 'exploratory', 'load', 'regression', 'smoke', 'manual', 'unit']);

/** The tester a `<Name> testing` label names, lowercased; null for any other label. */
export function testerNameFromLabel(label: string): string | null {
  const m = /^([a-z]+)[\s_-]?testing$/i.exec(label.trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  return NOT_PEOPLE.has(name) ? null : name;
}

/** The GitLab username a tester's first name means: an override, else the one member it can only be. */
export function resolveTester(name: string, members: string[], overrides: Record<string, string>): string | null {
  const pinned = overrides[name.toLowerCase()];
  if (pinned) return pinned;
  const hits = members.filter((u) => {
    const l = u.toLowerCase();
    return l === name || l.startsWith(`${name}.`);
  });
  return hits.length === 1 ? hits[0]! : null;
}

const MAX_REASON = 200;

function firstLine(text: string): string {
  const line = (text.split('\n')[0] ?? '').trim();
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line;
}

/** The line naming who must act and why — the whole of a thread reply. */
export function gateLine(o: { gate: Gate; reason: string; mentions: string[]; unnamed: string[] }): string {
  const who = [...o.mentions, ...o.unnamed.map((n) => `\`${n}\``)].join(' ') || '_nobody could be named_';
  return `${who} · *${o.gate.label}* — ${firstLine(o.reason)}`;
}

/** The ticket's one channel message: the ticket, then the first gate. */
export function rootText(o: { iid: number; title: string; url: string; line: string }): string {
  return `:raising_hand: *Needs action* — <${o.url}|#${o.iid} ${o.title}>\n${o.line}`;
}

/** Per ticket: the channel message's ts and the gates already told, as `<runId>:<gate>`. */
export type ActionLedger = Record<string, { ts?: string; told: string[] }>;

const LEDGER = join(STATE, 'slack-actions.json');

function readLedger(): ActionLedger {
  try {
    return existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) as ActionLedger : {};
  } catch {
    return {};
  }
}

function writeLedger(l: ActionLedger): void {
  mkdirSync(dirname(LEDGER), { recursive: true });
  const tmp = `${LEDGER}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(l, null, 2)}\n`);
  renameSync(tmp, LEDGER);
}

function readOverrides(): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, 'config', 'qa-testers.json'), 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw)
      .filter((e): e is [string, string] => !e[0].startsWith('_') && typeof e[1] === 'string')
      .map(([k, v]) => [k.toLowerCase(), v]));
  } catch {
    return {};
  }
}

export interface ActionDeps {
  channel: string;
  owner: string;
  post: (channel: string, text: string, threadTs?: string) => Promise<string | null>;
  issue: (iid: number) => Promise<{ assignees: string[]; labels: string[] } | null>;
  slackId: (username: string) => Promise<string | null>;
  members: () => Promise<string[]>;
  overrides: () => Record<string, string>;
  load: () => ActionLedger;
  save: (l: ActionLedger) => void;
}

async function defaultSlackId(username: string): Promise<string | null> {
  const { slackIdFor } = await import('../conductor/reviewgate.js');
  return slackIdFor(username);
}

const defaults = (): ActionDeps => ({
  channel: envOr('ONESHOT_ACTION_CHANNEL').trim(),
  owner: envOr('ONESHOT_OWNER_SLACK_ID').trim(),
  post: postTo,
  issue: async (iid) => {
    const res = await getIssue(iid);
    return res.ok && res.data
      ? { assignees: res.data.assignees.map((a) => a.username), labels: res.data.labels }
      : null;
  },
  slackId: defaultSlackId,
  members: projectMemberUsernames,
  overrides: readOverrides,
  load: readLedger,
  save: writeLedger,
});

/** Who to name for a gate: GitLab usernames to mention, and names that resolved to nobody. */
async function peopleFor(gate: Gate, issue: { assignees: string[]; labels: string[] }, d: ActionDeps)
  : Promise<{ usernames: string[]; unnamed: string[] }> {
  if (gate.role === 'qa') {
    const testers = issue.labels.map((l) => ({ label: l, name: testerNameFromLabel(l) }))
      .filter((t): t is { label: string; name: string } => t.name !== null);
    if (testers.length) {
      const members = await d.members();
      const overrides = d.overrides();
      const usernames: string[] = [];
      const unnamed: string[] = [];
      for (const t of testers) {
        const u = resolveTester(t.name, members, overrides);
        if (u) usernames.push(u); else unnamed.push(t.label);
      }
      return { usernames, unnamed };
    }
  }
  return { usernames: issue.assignees, unnamed: [] };
}

/**
 * Tell the needs-action channel that a run has stopped at a gate. A no-op when
 * the channel is unset, the stop is not a gate, or this gate of this run was
 * already told.
 */
export async function notifyNeedsAction(
  run: { iid: number; title: string; url: string; runId: string },
  status: 'parked' | 'blocked' | 'handoff', reason: string, overrides: Partial<ActionDeps> = {},
): Promise<void> {
  const d = { ...defaults(), ...overrides };
  try {
    if (!d.channel) return;
    const gate = gateForStop(status, reason);
    if (!gate) return;
    const ledger = d.load();
    const entry = ledger[String(run.iid)] ?? { told: [] };
    const key = `${run.runId}:${gate.key}`;
    if (entry.told.includes(key)) return;

    const issue = (await d.issue(run.iid)) ?? { assignees: [], labels: [] };
    const people = await peopleFor(gate, issue, d);
    const mentions: string[] = [];
    const unnamed = [...people.unnamed];
    for (const u of people.usernames) {
      const id = await d.slackId(u);
      if (id) mentions.push(`<@${id}>`); else unnamed.push(u);
    }
    if (!mentions.length && d.owner) mentions.push(`<@${d.owner}>`);

    const line = gateLine({ gate, reason, mentions, unnamed });
    const ts = entry.ts
      ? await d.post(d.channel, line, entry.ts)
      : await d.post(d.channel, rootText({ iid: run.iid, title: run.title, url: run.url, line }));
    if (!ts) return;
    ledger[String(run.iid)] = { ts: entry.ts ?? ts, told: [...entry.told, key] };
    d.save(ledger);
  } catch (err) {
    log.warn(`#${run.iid} — needs-action message not sent: ${(err as Error).message.slice(0, 160)}`);
  }
}
