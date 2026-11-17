/**
 * One Slack alert when this server's disk crosses 80% used, one more at 90%,
 * and nothing after that until it falls back below 75%. Each run database is a
 * copy of the baseline, so a full disk stops the next ticket from starting, and
 * the 80% message is the warning that leaves time to act.
 *
 * Quiet by construction: the level reached is kept in state/, so a disk that
 * sits at 82% for a week posts once, and so does a conductor restarted at 82%.
 * Posts to ONESHOT_ACTION_CHANNEL, mentioning ONESHOT_OWNER_SLACK_ID when set.
 * Never throws.
 */
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { STATE, envOr } from './config.js';
import { log } from './log.js';
import { postTo } from './slack.js';

export const ALERT_LEVELS = [80, 90] as const;
/** Below this the alerts re-arm, so a disk hovering on a threshold does not post every check. */
export const REARM_BELOW = 75;
const CHECK_EVERY_MS = 5 * 60_000;
const STATE_FILE = join(STATE, 'disk-alert.json');

/** Used share of the disk the way `df` reports it: used / (used + available to users). */
export function usedPercent(s: { blocks: number; bfree: number; bavail: number }): number {
  const used = s.blocks - s.bfree;
  const denom = used + s.bavail;
  return denom > 0 ? Math.round((100 * used) / denom) : 0;
}

/**
 * The level after this reading, and the threshold to announce, if any. `level`
 * is the highest threshold already announced (0 for none).
 */
export function diskAlertStep(pct: number, level: number): { level: number; announce: number | null } {
  if (pct < REARM_BELOW) return { level: 0, announce: null };
  const reached = [...ALERT_LEVELS].filter((t) => pct >= t).pop() ?? 0;
  return reached > level ? { level: reached, announce: reached } : { level, announce: null };
}

export function diskAlertText(o: { pct: number; freeBytes: number; totalBytes: number; owner: string }): string {
  const gb = (n: number): string => `${Math.round(n / 2 ** 30)} GB`;
  return `${o.owner ? `<@${o.owner}> ` : ''}:warning: *Oneshot server disk ${o.pct}% used* — `
    + `${gb(o.freeBytes)} free of ${gb(o.totalBytes)}. Each ticket's database is a copy of the baseline; `
    + 'free space before the next ticket cannot start.';
}

let lastCheck = 0;

function readLevel(): number {
  try {
    return existsSync(STATE_FILE) ? Number((JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { level?: unknown }).level) || 0 : 0;
  } catch {
    return 0;
  }
}

function writeLevel(level: number): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify({ level, at: new Date().toISOString() })}\n`);
}

/** Called every conductor tick; reads the disk at most every five minutes. */
export async function checkDiskAlert(now = Date.now()): Promise<void> {
  if (now - lastCheck < CHECK_EVERY_MS) return;
  lastCheck = now;
  const channel = envOr('ONESHOT_ACTION_CHANNEL').trim();
  if (!channel) return;
  try {
    const s = statfsSync(STATE);
    const pct = usedPercent(s);
    const prev = readLevel();
    const step = diskAlertStep(pct, prev);
    if (step.announce !== null) {
      const ts = await postTo(channel, diskAlertText({
        pct, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize, owner: envOr('ONESHOT_OWNER_SLACK_ID').trim(),
      }));
      if (!ts) return;
      log.warn(`disk ${pct}% used — alerted the needs-action channel`);
    }
    if (step.level !== prev) writeLevel(step.level);
  } catch (err) {
    log.warn(`disk alert check failed: ${(err as Error).message.slice(0, 160)}`);
  }
}
