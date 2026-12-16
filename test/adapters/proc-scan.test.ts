import { describe, expect, it } from "vitest";
import { createIdentify, mapLimit, scanProc, type ProcFs } from "../../src/adapters/proc-scan.js";

describe("mapLimit", () => {
  it("never runs more than the limit at once and keeps input order", async () => {
    let live = 0;
    let peak = 0;
    const out = await mapLimit([...Array(50).keys()], 4, async (n) => {
      peak = Math.max(peak, ++live);
      await new Promise((r) => setTimeout(r, 1));
      live--;
      return n * 2;
    });
    expect(peak).toBe(4);
    expect(out).toEqual([...Array(50).keys()].map((n) => n * 2));
  });
  it("handles fewer items than the limit and no items", async () => {
    expect(await mapLimit([1, 2], 8, async (n) => n)).toEqual([1, 2]);
    expect(await mapLimit([], 8, async (n) => n)).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")("createIdentify on Linux", () => {
  const stat = "4242 (sleep) S 1 4242 4242 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0";
  it("decides from /proc/<pid>/stat alone and never reads cmdline, which can block on a busy process (#60)", () => {
    const read: string[] = [];
    const identify = createIdentify((path) => {
      read.push(path);
      if (path.endsWith("/cmdline")) throw Object.assign(new Error("cmdline must not be read"), { code: "EAGAIN" });
      return stat;
    })!;
    expect(identify(4242, "987654")).toBe("same");
    expect(identify(4242, "1")).toBe("reused");
    expect(read).toEqual(["/proc/4242/stat", "/proc/4242/stat"]);
  });
  it("answers gone for a missing pid and unknown for any other read error", () => {
    const gone = createIdentify(() => { throw Object.assign(new Error("no such file"), { code: "ENOENT" }); })!;
    expect(gone(4242, "987654")).toBe("gone");
    const busy = createIdentify(() => { throw Object.assign(new Error("try again"), { code: "EAGAIN" }); })!;
    expect(busy(4242, "987654")).toBe("unknown");
  });
});

describe("scanProc", () => {
  const stat = (pid: number, pgid: number) => `${pid} (sh) S 1 ${pgid} ${pgid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${1000 + pid} 0 0`;
  const fakeFs = (pids: number[], read: string[]): ProcFs => ({
    readdir: async () => [...pids.map(String), "self", "meminfo"],
    readFile: async (path) => {
      read.push(path);
      const pid = Number(path.split("/")[2]);
      if (path.endsWith("/cmdline")) return `cmd${pid}\0--flag\0`;
      return stat(pid, pid === 30 ? 20 : pid);
    },
  });
  it("reads cmdline only for the rows wantArgs picks; the others carry [comm] (#61)", async () => {
    const read: string[] = [];
    const rows = await scanProc((e) => e.pgid === 20, fakeFs([10, 20, 30], read));
    expect(read.filter((p) => p.endsWith("/cmdline")).sort()).toEqual(["/proc/20/cmdline", "/proc/30/cmdline"]);
    expect(rows.map((r) => [r.pid, r.args, r.start])).toEqual([[10, "[sh]", "1010"], [20, "cmd20 --flag", "1020"], [30, "cmd30 --flag", "1030"]]);
  });
  it("reads no cmdline when no row is wanted, and every cmdline when wantArgs is absent", async () => {
    const none: string[] = [];
    await scanProc(() => false, fakeFs([10, 20], none));
    expect(none.filter((p) => p.endsWith("/cmdline"))).toEqual([]);
    const all: string[] = [];
    await scanProc(undefined, fakeFs([10, 20], all));
    expect(all.filter((p) => p.endsWith("/cmdline")).sort()).toEqual(["/proc/10/cmdline", "/proc/20/cmdline"]);
  });
  it("keeps [comm] when cmdline is empty or unreadable, and drops a process that exited before its stat was read", async () => {
    const fs: ProcFs = {
      readdir: async () => ["10", "20", "30"],
      readFile: async (path) => {
        if (path === "/proc/30/stat") throw Object.assign(new Error("gone"), { code: "ENOENT" });
        if (path === "/proc/10/cmdline") return "";
        if (path === "/proc/20/cmdline") throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return stat(Number(path.split("/")[2]), 1);
      },
    };
    expect((await scanProc(undefined, fs)).map((r) => [r.pid, r.args])).toEqual([[10, "[sh]"], [20, "[sh]"]]);
  });
});
