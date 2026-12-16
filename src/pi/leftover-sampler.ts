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
 * One bounded table read: the table, or null when the read failed, threw or timed out (the one-time warning is raised then).
 * Used by the sampler and the exit scan; null when no scanner is configured. `wantArgs` picks the rows whose command line is read (see `ProcScan`).
 */
export async function scanWithin(s: Services, wantArgs?: (e: ProcEntry) => boolean): Promise<ProcEntry[] | null> {
  const procs = s.procs;
  if (!procs) return null;
  let timer: TimerHandle | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = s.clock.setTimeout(() => resolve(null), SCAN_TIMEOUT_MS);
  });
  let table: ProcEntry[] | null = null;
  let cause = "the scan returned no table";
  try {
    table = await Promise.race([procs(wantArgs), timeout.then((): null => ((cause = `the read took longer than ${SCAN_TIMEOUT_MS / 1000} s`), null))]);
  } catch (e) {
    cause = e instanceof Error ? e.message : String(e);
    table = null;
  } finally {
    if (timer !== undefined) s.clock.clearTimeout(timer);
  }
  if (!table) samplerFor(s)?.unavailable(cause);
  return table;
}

const noArgs = (): boolean => false;

export interface LeftoverSampler {
  /** Starts tracking descendants of the shell `rootPid`; returns its (live, mutated) tracked map. */
  add(rootPid: number): Tracked;
  /** Stops tracking and returns what was seen. */
  remove(rootPid: number): Tracked;
  /** One-time operator notice that the process table cannot be read, naming `cause`. */
  unavailable(cause: string): void;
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
  let warned = false;

  const unavailable = (cause: string): void => {
    if (warned) return;
    warned = true;
    s.ui.notify(failure("process_scan_failed", { cause }), "warning");
  };
  const schedule = (): void => {
    if (timer !== undefined || busy || roots.size === 0) return;
    timer = s.clock.setTimeout(async () => {
      timer = undefined;
      busy = true;
      try {
        const table = await scanWithin(s, noArgs); // tracking needs pids, parents and start times only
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
    unavailable,
  };
  samplers.set(s.registry, sampler);
  return sampler;
}
