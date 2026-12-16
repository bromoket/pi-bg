// Issue #40 wiring with fakes: the scan never delays the state change (kill, shutdown and sawTerminal ordering), kills skip group
// members, one shared sampler serves all tasks, and an unreadable process table is reported once.
import { describe, expect, it } from "vitest";
import type { ProcEntry } from "../../src/core/leftovers.js";
import type { TaskSpec } from "../../src/contract.js";
import { killTasks } from "../../src/pi/kill.js";
import { startTask } from "../../src/pi/start-task.js";
import { w6bEnv, w6bFlush } from "./w6b-helpers.js";

const spec: TaskSpec = { command: "c", cwd: "/", hardTimeoutMs: null, bgTimeoutMs: null, notify: "done", startInBackground: true };
const entry = (pid: number, ppid: number, pgid: number, start = `s${pid}`): ProcEntry => ({ pid, ppid, pgid, sid: pgid, stat: "S", start, args: `p${pid}` });
const exit0 = { code: 0, signal: null };

type Procs = (wantArgs?: (e: ProcEntry) => boolean) => Promise<ProcEntry[] | null>;
function setup(procs: Procs, extra: Record<string, unknown> = {}) {
  const e = w6bEnv();
  const s = { ...e.s, procs, ...extra };
  const start = () => {
    const r = startTask(s, spec);
    if (!r.ok) throw new Error(r.message);
    return r;
  };
  return { e, s, start };
}

describe("the leftover scan never delays the state change", () => {
  it("a hanging scan: bg_kill's wait ends and the task is terminal at once (so sawTerminal sees it)", async () => {
    const { e, s, start } = setup(() => new Promise(() => {}));
    const r = start();
    const res = await killTasks(s, [r.task.id], "bg_kill");
    expect(res.killed).toEqual([r.task.id]);
    expect(e.s.registry.get(r.task.id)!.state).toBe("killed");
    expect(e.s.registry.get(r.task.id)!.leftovers).toBeUndefined();
  });

  it("a throwing scan and a null table: terminal, nothing reported, one notice for the unreadable table", async () => {
    for (const procs of [(() => Promise.reject(new Error("boom"))) as Procs, (async () => null) as Procs]) {
      const { e, start } = setup(procs);
      e.runner.script([{ at: 5000, exit: exit0 }]);
      const a = start();
      e.runner.script([{ at: 5000, exit: exit0 }]);
      const b = start();
      e.clock.advance(5000);
      await w6bFlush();
      expect(e.s.registry.get(a.task.id)!.state).toBe("exited");
      expect(e.s.registry.get(b.task.id)!.state).toBe("exited");
      expect(e.s.registry.get(a.task.id)!.leftovers).toBeUndefined();
      expect(e.notices.filter((n) => n.msg.includes("process table"))).toHaveLength(1);
    }
  });

  it("a late scan: terminal first, the leftovers arrive afterwards", async () => {
    let release!: (t: ProcEntry[]) => void;
    const { e, start } = setup(() => new Promise((r) => (release = r)));
    e.runner.script([{ at: 100, exit: exit0 }]);
    const r = start();
    const pgid = r.handle.pid!;
    e.clock.advance(100);
    await w6bFlush();
    expect(e.s.registry.get(r.task.id)!.state).toBe("exited");
    expect(e.s.registry.get(r.task.id)!.leftovers).toBeUndefined();
    release([entry(pgid + 1, 1, pgid)]);
    await w6bFlush();
    expect(e.s.registry.get(r.task.id)!.leftovers).toMatchObject([{ pid: pgid + 1, kind: "group", start: `s${pgid + 1}` }]);
  });
});

describe("exits caused by a stop", () => {
  it("do not report group members the runner is about to SIGKILL; a natural exit with the same table does", async () => {
    let table: ProcEntry[] = [];
    const { e, s, start } = setup(async () => table);
    const killed = start();
    table = [entry(killed.handle.pid! + 1, 1, killed.handle.pid!)];
    await killTasks(s, [killed.task.id], "bg_kill");
    await w6bFlush();
    expect(e.s.registry.get(killed.task.id)!.leftovers).toBeUndefined(); // negative: stop

    e.runner.script([{ at: 10, exit: exit0 }]);
    const natural = start();
    table = [entry(natural.handle.pid! + 1, 1, natural.handle.pid!)];
    e.clock.advance(10);
    await w6bFlush();
    expect(e.s.registry.get(natural.task.id)!.leftovers).toHaveLength(1);
  });

  it("still report a descendant that escaped the group", async () => {
    let table: ProcEntry[] = [];
    const { e, s, start } = setup(async () => table);
    const r = start();
    const root = r.handle.pid!;
    table = [entry(root, 1, root), entry(root + 5, root, root + 5)]; // child in its own group (setsid)
    e.clock.advance(2000); // one shared sample sees the child
    await w6bFlush();
    table = [entry(root + 5, 1, root + 5)]; // after the shell died: reparented
    await killTasks(s, [r.task.id], "bg_kill");
    await w6bFlush();
    expect(e.s.registry.get(r.task.id)!.leftovers).toMatchObject([{ pid: root + 5, kind: "escaped" }]);
  });
});

describe("cost", () => {
  it("the sampler reads no command line; the exit scan reads only those of rows that can become leftovers (#61)", async () => {
    const asked: { sample: boolean; wanted: number[] }[] = [];
    let table: ProcEntry[] = [];
    const { e, start } = setup(async (wantArgs) => {
      asked.push({ sample: asked.length === 0, wanted: wantArgs ? table.filter(wantArgs).map((r) => r.pid) : table.map((r) => r.pid) });
      return table;
    });
    e.runner.script([{ at: 3000, exit: exit0 }]);
    const r = start();
    const root = r.handle.pid!;
    const other = { ...entry(root + 9, 1, 777), sid: 777 };
    table = [entry(root, 1, root), entry(root + 5, root, root + 5), other]; // root + 5 left the group (setsid): tracked by the sample
    e.clock.advance(2000);
    await w6bFlush();
    table = [entry(root + 1, 1, root), { ...entry(root + 5, 1, root + 5), sid: root + 5 }, other];
    e.clock.advance(1000);
    await w6bFlush();
    expect(asked[0]).toEqual({ sample: true, wanted: [] });
    expect(asked[1].wanted).toEqual([root + 1, root + 5]);
  });

  it("one table read per interval however many tasks run, and none after the last exits", async () => {
    let reads = 0;
    const { e, start } = setup(async () => (reads++, []));
    for (let i = 0; i < 3; i++) {
      e.runner.script([{ at: 7000, exit: exit0 }]);
      start();
    }
    e.clock.advance(2000);
    await w6bFlush();
    expect(reads).toBe(1);
    e.clock.advance(5000);
    await w6bFlush();
    const atExit = reads;
    e.clock.advance(60_000);
    await w6bFlush();
    expect(reads).toBe(atExit); // sampler stopped (exit scans are skipped or already done)
  });

  it("the exit scan is skipped when the group is gone and nothing live was tracked; with a live group it runs", async () => {
    let reads = 0;
    let groupAlive = false;
    const { e, start } = setup(async () => (reads++, []), { pidAlive: (pid: number) => pid < 0 && groupAlive });
    e.runner.script([{ at: 100, exit: exit0 }]);
    start();
    e.clock.advance(100);
    await w6bFlush();
    expect(reads).toBe(0);
    groupAlive = true;
    e.runner.script([{ at: 100, exit: exit0 }]);
    start();
    e.clock.advance(100);
    await w6bFlush();
    expect(reads).toBe(1);
  });
});

describe("exit scans share one read (#63)", () => {
  it("tasks that end together share one exit read, and each gets its own leftovers with command lines", async () => {
    let reads = 0;
    let table: ProcEntry[] = [];
    const { e, start } = setup(async (wantArgs) => {
      reads++;
      return table.map((r) => (wantArgs && !wantArgs(r) ? { ...r, args: "[comm]" } : r));
    });
    const tasks = [0, 1, 2].map(() => {
      e.runner.script([{ at: 100, exit: exit0 }]);
      return start();
    });
    table = tasks.map((t) => entry(t.handle.pid! + 1, 1, t.handle.pid!));
    table.push(entry(9999, 1, 9999));
    e.clock.advance(100);
    await w6bFlush();
    expect(reads).toBe(1);
    for (const t of tasks) expect(e.s.registry.get(t.task.id)!.leftovers).toMatchObject([{ pid: t.handle.pid! + 1, command: `p${t.handle.pid! + 1}` }]);
  });

  it("exits while a read runs queue one shared read that starts after it, not one each", async () => {
    let reads = 0;
    let release!: (t: ProcEntry[]) => void;
    const { e, start } = setup(() => (reads++ === 0 ? new Promise<ProcEntry[]>((r) => (release = r)) : Promise.resolve([])));
    e.runner.script([{ at: 2100, exit: exit0 }]);
    start();
    e.runner.script([{ at: 2200, exit: exit0 }]);
    start();
    e.clock.advance(2000); // the sampler's read starts and hangs
    await w6bFlush();
    e.clock.advance(100); // first exit queues a read
    await w6bFlush();
    e.clock.advance(100); // second exit joins it
    await w6bFlush();
    release([]);
    await w6bFlush();
    expect(reads).toBe(2);
  });
});

describe("a hung scan cannot wedge the sampler or the exit scan", () => {
  it("a read that outlives its bound is never overlapped: later ticks are skipped until it ends, then sampling resumes (#62)", async () => {
    let reads = 0;
    let release!: (t: ProcEntry[]) => void;
    const { e, start } = setup(() => (reads++ === 0 ? new Promise<ProcEntry[]>((r) => (release = r)) : Promise.resolve([])));
    e.runner.script([{ at: 60_000, exit: exit0 }]);
    start();
    e.clock.advance(2000); // first read starts and hangs
    await w6bFlush();
    for (let i = 0; i < 5; i++) {
      e.clock.advance(2500); // its bound passes, or a skipped tick's interval
      await w6bFlush();
    }
    expect(reads).toBe(1); // no second read while the first runs
    release([]);
    await w6bFlush();
    e.clock.advance(2000);
    await w6bFlush();
    expect(reads).toBe(2);
  });

  it("a read that never settles is abandoned after leftoverScanAbandonMs, so the queue moves on and sampling resumes (#62)", async () => {
    let reads = 0;
    const { e, s, start } = setup(() => (reads++, new Promise<ProcEntry[]>(() => {})));
    s.config = () => ({ ...e.s.config(), leftoverScanAbandonMs: 10_000 });
    e.runner.script([{ at: 600_000, exit: exit0 }]);
    start();
    const tick = async (ms: number) => { e.clock.advance(ms); await w6bFlush(); };
    await tick(2000); // read 1 starts at t=2000 and never settles
    for (let t = 2000; t < 11_500; t += 500) await tick(500);
    expect(reads).toBe(1); // still within its abandon bound: no second read
    for (let i = 0; i < 6; i++) await tick(500); // past t=12000 the read is abandoned; the next tick starts read 2
    expect(reads).toBe(2);
  });

  it("only reads that time out count as misses, not skipped ticks; the warning comes after leftoverScanMisses in a row and a table resets the count (#62)", async () => {
    let hang = true;
    const pending: ((t: ProcEntry[]) => void)[] = [];
    const { e, s, start } = setup(() => (hang ? new Promise<ProcEntry[]>((r) => pending.push(r)) : Promise.resolve([])));
    s.config = () => ({ ...e.s.config(), leftoverScanMisses: 2 });
    e.runner.script([{ at: 600_000, exit: exit0 }]);
    start();
    const warned = () => e.notices.filter((n) => n.msg.includes("process table"));
    const tick = async (ms: number) => { e.clock.advance(ms); await w6bFlush(); };
    await tick(2000); await tick(2500); // read 1 times out: miss 1
    for (let i = 0; i < 4; i++) await tick(2000); // ticks skipped while read 1 still runs: not misses
    expect(warned()).toHaveLength(0);
    hang = false;
    pending.shift()!([]); // read 1 ends late
    await w6bFlush();
    await tick(2000); // a table: the count resets
    hang = true;
    await tick(2000); await tick(2500); // miss 1
    expect(warned()).toHaveLength(0);
    pending.shift()!([]); // let it end so the next read is not skipped
    await w6bFlush();
    await tick(2000); await tick(2500); // miss 2
    expect(warned()).toHaveLength(1);
    expect(warned()[0].msg).toContain("2 reads in a row took longer than 2.5 s");
    expect(warned()[0].msg).toContain("keeps reading");
  });

  it("an exit scan that hangs times out and reports nothing", async () => {
    const { e, start } = setup(() => new Promise(() => {}));
    e.runner.script([{ at: 100, exit: exit0 }]);
    const r = start();
    e.clock.advance(100);
    await w6bFlush();
    let settled = false;
    void r.leftoversDone.then(() => (settled = true));
    await w6bFlush();
    expect(settled).toBe(false);
    e.clock.advance(2500);
    await w6bFlush();
    expect(settled).toBe(true);
    expect(e.s.registry.get(r.task.id)!.state).toBe("exited");
  });
});

describe("review fixes", () => {
  it("the warning names the cause: a thrown error, a timeout, no table", async () => {
    for (const [procs, cause, advance] of [
      [(() => Promise.reject(new Error("ps failed: ENOENT"))) as Procs, "ps failed: ENOENT", 0],
      [(() => new Promise(() => {})) as Procs, "longer than 2.5 s", 2500],
      [(async () => null) as Procs, "returned no table", 0],
    ] as const) {
      const { e, s, start } = setup(procs);
      s.config = () => ({ ...e.s.config(), leftoverScanMisses: 1 });
      e.runner.script([{ at: 100, exit: exit0 }]);
      start();
      e.clock.advance(2000);
      await w6bFlush();
      e.clock.advance(advance);
      await w6bFlush();
      expect(e.notices.find((n) => n.msg.includes("process table"))?.msg).toContain(cause);
    }
  });

  it("services sharing a registry (a keepOnReload reload) share one sampler: one read per interval", async () => {
    let reads = 0;
    const { e, s, start } = setup(async () => (reads++, []));
    start();
    const s2 = { ...s }; // new Services around the same registry
    const r2 = startTask(s2, spec);
    if (!r2.ok) throw new Error(r2.message);
    e.clock.advance(2000);
    await w6bFlush();
    expect(reads).toBe(1);
  });
});

describe("adoption window from the starter (#46)", () => {
  it("opens when the exit scan attaches leftovers, so bg_adopt can claim them; a task without leftovers opens none", async () => {
    const { windowsFor } = await import("../../src/pi/adopt.js");
    let table: ProcEntry[] = [];
    const { e, s, start } = setup(async () => table, { identify: () => "same" });
    e.runner.script([{ at: 10, exit: exit0 }]);
    const r = start();
    table = [entry(r.handle.pid! + 1, 1, r.handle.pid!)];
    e.clock.advance(10);
    await w6bFlush();
    const pid = r.handle.pid! + 1;
    expect(windowsFor(s).claim(r.task.id, pid)).toMatchObject({ ok: true, leftover: { pid } });
    e.runner.script([{ at: 10, exit: exit0 }]);
    const clean = start();
    table = [];
    e.clock.advance(10);
    await w6bFlush();
    expect(windowsFor(s).claim(clean.task.id, 1)).toEqual({ ok: false, reason: "unknown_pid" });
  });
});
