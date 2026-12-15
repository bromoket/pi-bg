import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogReadResult, LogStore, LogWriter, StreamName, TaskId } from "../contract.js";

/** Injectable low-level I/O (tests simulate write failures). */
export interface LogIo { writeSync(fd: number, buf: Uint8Array, offset: number, length: number): number; }

export function resolveBaseDir(logDir: string | null): string {
  if (logDir) return logDir;
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `pi-bg-${uid}`);
}

/** Checks the default base directory is a real directory we own; tightens a loose mode. Returns an error message, or undefined when it is safe to use. */
function verifyPrivateBase(dir: string): string | undefined {
  const st = nodeFs.lstatSync(dir);
  if (st.isSymbolicLink()) {
    return `Refusing to use log directory ${dir}: it is a symbolic link, so another user may control where logs are written. Remove it, or set output.logDir to a directory you own.`;
  }
  if (!st.isDirectory()) {
    return `Refusing to use log directory ${dir}: it is not a directory. Remove it, or set output.logDir to a directory you own.`;
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    return `Refusing to use log directory ${dir}: it is owned by another user (uid ${st.uid}), who could read or replace the logs. Remove it if you can, or set output.logDir to a directory you own.`;
  }
  if ((st.mode & 0o077) !== 0) nodeFs.chmodSync(dir, 0o700);
  return undefined;
}

const ID_RE = /^[A-Za-z0-9_-]+$/;
const fileName = (id: string, s: StreamName) => (s === "combined" ? `${id}.log` : `${id}.${s}.log`);

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // existence probe only, no signal is delivered
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Bytes of the log files (`*.log`, regular files only, links not followed) in the session directories under `baseDir`: what the total budget counts. */
function usedBytes(baseDir: string): number {
  let used = 0;
  for (const name of nodeFs.readdirSync(baseDir)) {
    const dir = join(baseDir, name);
    try {
      if (!nodeFs.lstatSync(dir).isDirectory()) continue;
      for (const f of nodeFs.readdirSync(dir)) {
        const st = nodeFs.lstatSync(join(dir, f));
        if (st.isFile() && f.endsWith(".log")) used += st.size;
      }
    } catch { /* an entry that vanished or cannot be read counts as empty */ }
  }
  return used;
}

/** Appends to a log file without following a symbolic link planted at its name. */
const APPEND_NOFOLLOW = nodeFs.constants.O_WRONLY | nodeFs.constants.O_APPEND | nodeFs.constants.O_CREAT | (nodeFs.constants.O_NOFOLLOW ?? 0);

/** `maxTotalLogBytes` 0 or absent: no total budget, only the per-log `maxLogBytes`. */
export function createFsLogStore(opts: { baseDir: string; sessionId: string; maxLogBytes: number; maxTotalLogBytes?: number; io?: LogIo }): LogStore {
  const io: LogIo = opts.io ?? { writeSync: (fd, buf, off, len) => nodeFs.writeSync(fd, buf, off, len) };
  const sessionDir = join(opts.baseDir, opts.sessionId);
  const totalBudget = opts.maxTotalLogBytes && opts.maxTotalLogBytes > 0 ? opts.maxTotalLogBytes : 0;
  /** Bytes the total budget counts: measured on disk at each open, then raised by this store's own writes. */
  let budgetUsed = 0;
  let dirReady = false;

  function ensureDir(): string | undefined {
    if (dirReady) return undefined;
    try {
      nodeFs.mkdirSync(opts.baseDir, { recursive: true, mode: 0o700 });
      // Only the default directory under the shared temp dir can be pre-created by another user; a configured logDir is the user's own choice.
      if (opts.baseDir === resolveBaseDir(null)) {
        const unsafe = verifyPrivateBase(opts.baseDir);
        if (unsafe) return unsafe;
      }
      nodeFs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      // A session directory planted as a link would redirect every log; check before chmod, which follows links.
      const st = nodeFs.lstatSync(sessionDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return `Refusing to use log directory ${sessionDir}: it is ${st.isSymbolicLink() ? "a symbolic link" : "not a directory"}. Remove it, or set output.logDir to a directory you own.`;
      }
      nodeFs.chmodSync(sessionDir, 0o700);
      // writeFileSync would follow a link planted at owner.pid and truncate its target.
      const pidFd = nodeFs.openSync(join(sessionDir, "owner.pid"), nodeFs.constants.O_WRONLY | nodeFs.constants.O_CREAT | nodeFs.constants.O_TRUNC | (nodeFs.constants.O_NOFOLLOW ?? 0), 0o600);
      try { nodeFs.writeSync(pidFd, String(process.pid)); } finally { nodeFs.closeSync(pidFd); }
      dirReady = true;
      return undefined;
    } catch (e) {
      return `Cannot create log directory ${sessionDir}: ${(e as Error).message}. Make it writable or set output.logDir to a writable directory.`;
    }
  }

  return {
    open(id: TaskId): LogWriter | { error: string } {
      if (!ID_RE.test(id)) return { error: `Invalid task id for a log file: ${id}. Use ids of the form bg<N>.` };
      const err = ensureDir();
      if (err) return { error: err };
      if (totalBudget > 0) {
        budgetUsed = usedBytes(opts.baseDir);
        if (budgetUsed >= totalBudget) {
          return { error: `The total log budget of ${totalBudget} bytes is used up (${budgetUsed} bytes under ${opts.baseDir}). Output is kept in memory only. Logs of ended sessions are removed after output.logRetentionDays; raise output.maxTotalLogBytes to keep more.` };
        }
      }
      const fds = new Map<StreamName, number>();
      let degraded: string | null = null;
      let capped = false;
      let closed = false;
      let written = 0;
      const open = (s: StreamName): number | undefined => {
        let fd = fds.get(s);
        if (fd !== undefined) return fd;
        try {
          fd = nodeFs.openSync(join(sessionDir, fileName(id, s)), APPEND_NOFOLLOW, 0o600);
          nodeFs.fchmodSync(fd, 0o600);
          fds.set(s, fd);
          return fd;
        } catch (e) {
          degraded = `Cannot open log file: ${(e as Error).message}. Output is kept in memory only; check disk space and permissions.`;
          return undefined;
        }
      };
      if (open("combined") === undefined) return { error: degraded! };
      const writeAll = (fd: number, buf: Uint8Array) => {
        let off = 0;
        let retried = false;
        while (off < buf.length) {
          try {
            off += io.writeSync(fd, buf, off, buf.length - off);
          } catch (e) {
            // Retry policy: one immediate retry for transient EAGAIN/EINTR; anything else degrades.
            const code = (e as NodeJS.ErrnoException).code;
            if (!retried && (code === "EAGAIN" || code === "EINTR")) { retried = true; continue; }
            throw e;
          }
        }
      };
      const writer: LogWriter = {
        path: join(sessionDir, fileName(id, "combined")),
        get degraded() { return degraded; },
        write(chunk, stream) {
          if (closed || degraded || capped || chunk.length === 0) return; // a late write after close() must not reopen a file
          try {
            let data = chunk;
            const targets: StreamName[] = stream === "combined" ? ["combined"] : ["combined", stream];
            const perLog = opts.maxLogBytes - written;
            // A split stream lands in two files, so the total budget is shared between them.
            const perTotal = totalBudget > 0 ? Math.floor((totalBudget - budgetUsed) / targets.length) : Number.POSITIVE_INFINITY;
            let reason: "log" | "total" | undefined;
            if (data.length > Math.min(perLog, perTotal)) {
              reason = perTotal < perLog ? "total" : "log";
              data = data.subarray(0, Math.max(0, Math.min(perLog, perTotal)));
              capped = true;
            }
            for (const t of targets) {
              const fd = open(t);
              if (fd === undefined) return;
              writeAll(fd, data);
            }
            written += data.length;
            budgetUsed += data.length * targets.length;
            if (capped) {
              const marker = Buffer.from(
                reason === "total"
                  ? `\n[pi-bg: total log budget of ${totalBudget} bytes reached; further output is not written to this file]\n`
                  : `\n[pi-bg: log size limit of ${opts.maxLogBytes} bytes reached; further output is not written to this file]\n`,
              );
              for (const fd of fds.values()) writeAll(fd, marker);
              budgetUsed += marker.length * fds.size;
            }
          } catch (e) {
            degraded = `Log write failed: ${(e as Error).message}. Output is kept in memory only; free disk space or fix permissions.`;
          }
        },
        async close() {
          closed = true;
          for (const fd of fds.values()) {
            try { nodeFs.closeSync(fd); } catch { /* already closed */ }
          }
          fds.clear();
        },
      };
      return writer;
    },

    async read(id, stream, offset, maxBytes): Promise<LogReadResult | { error: string }> {
      if (!ID_RE.test(id)) return { error: `Invalid task id: ${id}.` };
      const p = join(sessionDir, fileName(id, stream));
      let fh: nodeFs.promises.FileHandle | undefined;
      try {
        fh = await nodeFs.promises.open(p, "r");
        const { size } = await fh.stat();
        const start = Math.min(Math.max(0, offset), size);
        const buf = Buffer.alloc(Math.max(0, Math.min(maxBytes, size - start)));
        const { bytesRead } = await fh.read(buf, 0, buf.length, start);
        return { bytes: buf.subarray(0, bytesRead), nextOffset: start + bytesRead, totalBytes: size };
      } catch (e) {
        return { error: `Cannot read ${stream} log for ${id}: ${(e as Error).message}. The task may not have produced a ${stream} log (only some runners split streams); try stream "combined".` };
      } finally {
        await fh?.close();
      }
    },

    async gc(olderThanMs) {
      const removed: string[] = [];
      let entries: string[];
      try {
        entries = nodeFs.readdirSync(opts.baseDir);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return { removed };
        throw new Error(`Cannot list log directory ${opts.baseDir}: ${(e as Error).message}`);
      }
      const cutoff = Date.now() - olderThanMs;
      for (const name of entries) {
        const dir = join(opts.baseDir, name);
        if (dir === sessionDir) continue;
        try {
          if (!nodeFs.statSync(dir).isDirectory()) continue;
          let newest = nodeFs.statSync(dir).mtimeMs;
          for (const f of nodeFs.readdirSync(dir)) newest = Math.max(newest, nodeFs.statSync(join(dir, f)).mtimeMs);
          if (newest >= cutoff) continue;
          // Only directories pi-bg created carry an owner.pid holding a pid (written by every version since v0.1.0); anything else in a shared logDir is not ours to delete.
          let ownerText: string;
          try { ownerText = nodeFs.readFileSync(join(dir, "owner.pid"), "utf8").trim(); } catch { continue; }
          if (!/^\d+$/.test(ownerText)) continue;
          const owner = Number(ownerText);
          if (owner === process.pid) continue;
          if (!(owner > 0 && Number.isSafeInteger(owner))) continue;
          if (pidAlive(owner)) continue;
          nodeFs.rmSync(dir, { recursive: true, force: true });
          removed.push(dir);
        } catch { /* skip entries we cannot inspect */ }
      }
      return { removed };
    },
  };
}
