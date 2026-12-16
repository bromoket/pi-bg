import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { compareIdentity, type Identity } from "../core/adopt.js";
import { parseProcStat, parsePs, type ProcEntry } from "../core/leftovers.js";

/**
 * Reads the process table. A failure to read it (no `ps`, unreadable /proc) rejects with the cause, null means no table; either way leftovers are not reported and one warning names the cause.
 * `wantArgs` picks the rows whose command line is needed (absent: every row). On Linux the other rows carry `[comm]` as `args` and their `cmdline` is not read:
 * the kernel serves it only after taking the target's memory-map lock, so a process that maps and unmaps memory heavily stalls the read (#61).
 */
export type ProcScan = (wantArgs?: (e: ProcEntry) => boolean) => Promise<ProcEntry[] | null>;

/** The two /proc reads the Linux scan makes (tests pass a fake). */
export interface ProcFs {
  readdir(path: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
}

const nodeProcFs: ProcFs = { readdir: (p) => readdir(p), readFile: (p) => readFile(p, "utf8") };

/** At most `limit` calls of `fn` run at once, so a scan of thousands of processes cannot exhaust the file-handle limit. Results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const PROC_READ_CONCURRENCY = 32;

/** Linux: read /proc directly (no fork; start time is the kernel starttime in ticks): `stat` for every process, `cmdline` only for the rows `wantArgs` picks. */
export async function scanProc(wantArgs?: (e: ProcEntry) => boolean, fs: ProcFs = nodeProcFs): Promise<ProcEntry[]> {
  const names = (await fs.readdir("/proc")).filter((n) => /^\d+$/.test(n));
  const rows = await mapLimit(names, PROC_READ_CONCURRENCY, async (n) => {
    try {
      return parseProcStat(await fs.readFile(`/proc/${n}/stat`), "");
    } catch {
      return null; // exited while we read it
    }
  });
  const out = rows.filter((r): r is ProcEntry => r !== null);
  if (out.length === 0) throw new Error("/proc listed no readable process");
  await mapLimit(wantArgs ? out.filter(wantArgs) : out, PROC_READ_CONCURRENCY, async (e) => {
    const args = (await fs.readFile(`/proc/${e.pid}/cmdline`).catch(() => "")).replace(/\0/g, " ").trim();
    if (args) e.args = args; // empty for kernel threads and for a process that exited meanwhile: keep `[comm]`
  });
  return out;
}

function scanPs(withSid: boolean): Promise<ProcEntry[]> {
  const cols = `pid=,ppid=,pgid=,${withSid ? "sid=," : ""}stat=,lstart=,args=`;
  return new Promise((resolve, reject) => {
    try {
      execFile("ps", ["-A", "-ww", "-o", cols], { env: { ...process.env, LC_ALL: "C" }, timeout: 2000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(new Error(`ps failed: ${err.message}`));
        const rows = parsePs(stdout, withSid);
        if (rows.length === 0) return reject(new Error("ps printed no parsable process row"));
        resolve(rows);
      });
    } catch (e) {
      reject(new Error(`ps could not be started: ${e instanceof Error ? e.message : String(e)}`));
    }
  });
}

/**
 * Process-table scan (null on Windows). Linux reads /proc and falls back to `ps` with a session id column; other POSIX systems use `ps`
 * (macOS `ps` has no session id column, so `sid` is absent and the start time is `lstart`, one-second resolution).
 */
export function createProcScan(): ProcScan | null {
  if (process.platform === "win32") return null;
  if (process.platform === "linux") {
    return async (wantArgs) => {
      try {
        return await scanProc(wantArgs);
      } catch (procError) {
        try {
          return await scanPs(true);
        } catch (psError) {
          throw new Error(`${(procError as Error).message}; ${(psError as Error).message}`);
        }
      }
    };
  }
  return () => scanPs(false);
}

/** True when `pid` exists (a negative `pid` asks for a process group): `kill(pid, 0)` sends no signal. EPERM means it exists. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Synchronous identity probe for bg_adopt, the leftover stop policy and the adopted-task watcher (issue #46): is `pid` still the process that started at `start`? Null on Windows. */
export type ProcIdentify = (pid: number, start: string) => Identity;

const HAVE_PROC = process.platform === "linux" && existsSync("/proc/self/stat");

/** Poll interval for the identity of an adopted task: cheap `/proc` reads twice a second, `ps` forks (blocking the main thread) every 5 s. */
export const IDENTIFY_POLL_MS = HAVE_PROC ? 500 : 5000;

/** Reads one process: its row, null when no such process, undefined when the read failed (the answer is then `unknown`, never a guess). */
function readOne(pid: number, readProc: (path: string) => string): ProcEntry | null | undefined {
  if (HAVE_PROC) {
    try {
      // Only `stat`: identity is its state and start time. `cmdline` waits on the target's memory-map lock and stalled this synchronous read for
      // hundreds of milliseconds per call against a process that maps and unmaps memory heavily (#60).
      return parseProcStat(readProc(`/proc/${pid}/stat`), "") ?? undefined;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ESRCH" ? null : undefined;
    }
  }
  try {
    const out = execFileSync("ps", ["-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,args=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" }, timeout: 2000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return parsePs(out, false).find((r) => r.pid === pid) ?? null;
  } catch (e) {
    const status = (e as { status?: number }).status;
    return status === 1 ? null : undefined; // `ps -p` exits 1 when the pid does not exist
  }
}

/** `readProc` reads one /proc file synchronously (tests pass a fake). */
export function createIdentify(readProc: (path: string) => string = (path) => readFileSync(path, "utf8")): ProcIdentify | null {
  if (process.platform === "win32") return null;
  return (pid, start) => {
    const entry = readOne(pid, readProc);
    return entry === undefined ? "unknown" : compareIdentity(entry, start);
  };
}

/** Sends a signal to one pid (not its group). A pid that is already gone (ESRCH) is not an error; anything else, such as EPERM, is thrown so no one reports a stop that did not happen. */
export function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}
