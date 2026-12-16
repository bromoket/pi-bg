// One shared sampler for all running tasks (issue #40): a single process-table read per interval, however many tasks run.
// Each registered shell root accumulates its descendants (see core/leftovers.ts `track`), so processes that later leave the task's group can be named at exit.

import { failure } from "../core/format.js";
import { prune, track, type ProcEntry, type Tracked } from "../core/leftovers.js";
import type { TaskRegistry } from "../core/registry.js";
import type { Services } from "./runtime.js";
import type { TimerHandle } from "../contract.js";

/** Interval between table reads while any task runs; a process that escapes and double-forks between two reads is missed. */
export const LEFTOVER_SAMPLE_MS = 2000;

/** Longest a process-table read may take before it counts as failed (a hung read must not wedge the sampler or the exit scan). */
export const SCAN_TIMEOUT_MS = 2500;

/**
 * One bounded table read: the table, or null when the read failed, threw or timed out. Used by the sampler and the exit scan; null when no scanner is
 * configured. `wantArgs` picks the rows whose command line is read (see `ProcScan`).
 *
 * Reads never overlap (#62): a read that outlives its bound keeps running, and the next one starts only after it ends or, if it never settles, after
 * `leftoverScanAbandonMs` from its start, when it is abandoned and the queue moves on (a hung /proc read must not stall every later scan). With `skipIfBusy` (the
 * sampler's ticks) a read is not queued at all while one runs; a skipped tick is not counted. A timed-out read is a miss, not a failure: the warning is raised only after
 * `leftoverScanMisses` misses in a row, and any table resets the count. A read that throws or returns no table warns at once (no `ps`, no /proc).
 */
export async function scanWithin(s: Services, wantArgs?: (e: ProcEntry) => boolean, opts: { skipIfBusy?: boolean; onStart?: () => void } = {}): Promise<ProcEntry[] | null> {
  const procs = s.procs;
  if (!procs) return null;
  const st = scanStateFor(s);
  const miss = (): null => {
    st.misses++;
    if (st.misses >= s.config().leftoverScanMisses) warnOnce(s, st, `${st.misses} reads in a row took longer than ${SCAN_TIMEOUT_MS / 1000} s`);
    return null;
  };
  if (opts.skipIfBusy && st.running > 0) return null; // skipped, not a miss: the running read already counts if it times out
  st.running++;
  const prev = st.tail;
  let release!: () => void;
  st.tail = new Promise<void>((r) => (release = r));
  let ended = false;
  let abandon: TimerHandle | undefined;
  /** The read settled or was abandoned: free the queue once. */
  const end = (): void => {
    if (ended) return;
    ended = true;
    if (abandon !== undefined) s.clock.clearTimeout(abandon);
    st.running--;
    release();
  };
  const read = prev.then(() => {
    opts.onStart?.();
    abandon = s.clock.setTimeout(end, s.config().leftoverScanAbandonMs);
    (abandon as { unref?: () => void } | undefined)?.unref?.();
    return procs(wantArgs);
  });
  void read.then(end, end);
  let timer: TimerHandle | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = s.clock.setTimeout(() => resolve("timeout"), SCAN_TIMEOUT_MS);
  });
  try {
    const table = await Promise.race([read, timeout]);
    if (table === "timeout") return miss();
    if (!table) {
      warnOnce(s, st, "the scan returned no table");
      return null;
    }
    st.misses = 0;
    return table;
  } catch (e) {
    warnOnce(s, st, e instanceof Error ? e.message : String(e));
    return null;
  } finally {
    if (timer !== undefined) s.clock.clearTimeout(timer);
  }
}

/**
 * The exit scan of a task (#63): one read shared by every exit that asks before it starts, with the command lines that any of them needs. A read that
 * already started is not joined, since it could miss processes created just before a later exit; a joiner's 2.5 s bound counts from the batch's start.
 */
export function exitScan(s: Services, wantArgs: (e: ProcEntry) => boolean): Promise<ProcEntry[] | null> {
  const st = scanStateFor(s);
  let batch = st.exitBatch;
  if (!batch) {
    const wants: ((e: ProcEntry) => boolean)[] = [];
    const b: ExitBatch = { wants, table: Promise.resolve(null) };
    b.table = scanWithin(s, (e) => wants.some((w) => w(e)), { onStart: () => { if (st.exitBatch === b) st.exitBatch = undefined; } });
    st.exitBatch = batch = b;
  }
  batch.wants.push(wantArgs);
  return batch.table;
}

interface ExitBatch {
  wants: ((e: ProcEntry) => boolean)[];
  table: Promise<ProcEntry[] | null>;
}

interface ScanState {
  /** Exit scans not yet started: a later exit joins it instead of queueing its own read. */
  exitBatch?: ExitBatch;
  /** Reads started and not yet ended, including one that outlived its bound. */
  running: number;
  /** Ends when the last queued read ends: the next read starts after it. */
  tail: Promise<void>;
  /** Timed-out or skipped reads since the last table. */
  misses: number;
  warned: boolean;
}

// Keyed by the registry like the sampler, so a keepOnReload reload shares the queue and the one-time warning.
const scanStates = new WeakMap<TaskRegistry, ScanState>();

function scanStateFor(s: Services): ScanState {
  let st = scanStates.get(s.registry);
  if (!st) scanStates.set(s.registry, (st = { running: 0, tail: Promise.resolve(), misses: 0, warned: false }));
  return st;
}

/** One-time operator notice per session that the process table cannot be read, naming `cause`. */
function warnOnce(s: Services, st: ScanState, cause: string): void {
  if (st.warned) return;
  st.warned = true;
  s.ui.notify(failure("process_scan_failed", { cause }), "warning");
}

const noArgs = (): boolean => false;

export interface LeftoverSampler {
  /** Starts tracking descendants of the shell `rootPid`; returns its (live, mutated) tracked map. */
  add(rootPid: number): Tracked;
  /** Stops tracking and returns what was seen. */
  remove(rootPid: number): Tracked;
}

// Keyed by the registry, not by Services: a keepOnReload reload builds a new Services around the same registry (DESIGN 17), and tasks of both instances must share one sampler.
const samplers = new WeakMap<TaskRegistry, LeftoverSampler>();

export function samplerFor(s: Services): LeftoverSampler | null {
  const procs = s.procs;
  if (!procs) return null;
  const have = samplers.get(s.registry);
  if (have) return have;
  const roots = new Map<number, Tracked>();
  let timer: TimerHandle | undefined;
  let busy = false;
  const schedule = (): void => {
    if (timer !== undefined || busy || roots.size === 0) return;
    timer = s.clock.setTimeout(async () => {
      timer = undefined;
      busy = true;
      try {
        const table = await scanWithin(s, noArgs, { skipIfBusy: true }); // tracking needs pids, parents and start times only; a tick while a read runs is skipped
        if (table) for (const [pid, tracked] of roots) { track(tracked, table, pid); prune(tracked, table); }
      } finally {
        busy = false;
      }
      schedule();
    }, LEFTOVER_SAMPLE_MS);
    (timer as { unref?: () => void } | undefined)?.unref?.(); // the system clock returns a Node timer; the sampler must not keep the process alive
  };
  const sampler: LeftoverSampler = {
    add(rootPid) {
      const t: Tracked = new Map();
      roots.set(rootPid, t);
      schedule();
      return t;
    },
    remove(rootPid) {
      const t = roots.get(rootPid) ?? new Map();
      roots.delete(rootPid);
      if (roots.size === 0 && timer !== undefined) {
        s.clock.clearTimeout(timer);
        timer = undefined;
      }
      return t;
    },
  };
  samplers.set(s.registry, sampler);
  return sampler;
}
