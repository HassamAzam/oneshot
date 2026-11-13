/**
 * The server's own headroom: free disk, available memory, and how many more
 * ticket databases fit. Each ticket's run is a copy of the baseline database,
 * so disk is what runs out first as the fleet takes more tickets at once.
 *
 * Every reading is best effort. A dashboard that cannot read one shows it as
 * unknown rather than failing the page.
 */
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { STATE, seedFrom } from '../../src/lib/config.js';
import { pgClient, pgTarget } from '../../src/lib/rundb.cjs';

export interface MachineStats {
  diskTotal: number | null;
  diskFree: number | null;
  memTotal: number;
  memAvailable: number;
  /** Size of the baseline every run database is copied from; null when it cannot be read. */
  runDbBytes: number | null;
  /** Further run databases that fit while keeping RESERVE_BYTES free. */
  runsThatFit: number | null;
}

const GIB = 2 ** 30;
/** Left free for Postgres, logs and the OS: a copy is never allowed to fill the disk. */
export const RESERVE_BYTES = 10 * GIB;
const BASELINE_TTL_MS = 10 * 60_000;

export function runsThatFit(diskFree: number | null, runDbBytes: number | null, reserve = RESERVE_BYTES): number | null {
  if (diskFree === null || !runDbBytes || runDbBytes <= 0) return null;
  return Math.max(0, Math.floor((diskFree - reserve) / runDbBytes));
}

/** `56 GB`, `1.1 GB`, `512 MB` — one decimal below ten, whole numbers above. */
export function fmtBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u += 1; }
  return `${v < 10 && u > 0 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

/** MemAvailable from /proc/meminfo, in bytes; null when the text carries none. */
export function parseMemAvailable(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
  return m ? Number(m[1]) * 1024 : null;
}

function memAvailable(): number {
  try {
    if (existsSync('/proc/meminfo')) return parseMemAvailable(readFileSync('/proc/meminfo', 'utf8')) ?? freemem();
  } catch { /* not Linux, or unreadable: freemem is the fallback */ }
  return freemem();
}

function disk(path: string): { total: number | null; free: number | null } {
  try {
    const s = statfsSync(path);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return { total: null, free: null };
  }
}

let baselineCache: { at: number; bytes: number | null } | null = null;

/** The baseline's size, asked of Postgres at most every ten minutes. */
function baselineBytes(now: number): number | null {
  if (baselineCache && now - baselineCache.at < BASELINE_TTL_MS) return baselineCache.bytes;
  let bytes: number | null = null;
  try {
    const settings = join(seedFrom(), 'hrdb', 'local_settings.py');
    const pg = pgTarget(process.env, existsSync(settings) ? readFileSync(settings, 'utf8') : null);
    const out = pgClient(pg).psql(`SELECT pg_database_size('${pg.baseline.replace(/'/g, "''")}')`, 10_000);
    const n = Number(out);
    bytes = Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    bytes = null;
  }
  baselineCache = { at: now, bytes };
  return bytes;
}

export function machineStats(now = Date.now(), path = STATE): MachineStats {
  const d = disk(path);
  const runDbBytes = baselineBytes(now);
  return {
    diskTotal: d.total,
    diskFree: d.free,
    memTotal: totalmem(),
    memAvailable: memAvailable(),
    runDbBytes,
    runsThatFit: runsThatFit(d.free, runDbBytes),
  };
}
