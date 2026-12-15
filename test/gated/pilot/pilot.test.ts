// The fork's Pi entry (src/pilot.ts) in a real AgentSession, with the operator limits the harness deploys.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLive, skipReason, sleep, until, type Live } from "../support/harness.js";

const skip = skipReason("pilot");
let live: Live | undefined;
afterEach(async () => { await live?.cleanup(); live = undefined; });

const PILOT_CONFIG = {
  bgTimeoutSeconds: 30,
  notify: { default: "done", delivery: "nextTurn", wake: false, batchMs: 0 },
  maxRunningTasks: 8,
  output: { maxLogBytes: 4 * 1024 * 1024, maxTotalLogBytes: 64 * 1024 * 1024, logRetentionDays: 7 },
};
const customs = (l: Live) => l.session.messages.filter((m: any) => m.role === "custom" && m.customType === "pi-bg:task");

describe.skipIf(!!skip)("pilot entry (real pi-bg pilot in a real AgentSession)", () => {
  it("a headless (print mode) session keeps Pi's bash: commands run, a background request is refused, nothing is tracked", async () => {
    live = await createLive(PILOT_CONFIG, { entry: "pilot", mode: "print" });
    live.faux.setResponses([
      live.toolTurn(live.call("bash", { command: "echo headless-ok" }, "f1")),
      live.toolTurn(live.call("bash", { command: "sleep 3171", run_in_background: true }, "b1")),
      live.text("ok"),
    ]);
    await live.session.prompt("go");
    const f = live.toolResults().find((r) => r.id === "f1")!;
    expect(f.isError).toBe(false);
    expect(f.text).toContain("headless-ok");
    const b = live.toolResults().find((r) => r.id === "b1")!;
    expect(b.isError).toBe(true);
    expect(b.text).toContain("print mode");
    expect(customs(live)).toEqual([]);
  }, 30_000);

  it("the session's tools are bash and the four task tools", async () => {
    live = await createLive(PILOT_CONFIG, { entry: "pilot", mode: "tui" });
    const names = live.session.getActiveToolNames().filter((n: string) => n === "bash" || n.startsWith("bg_"));
    expect(names.sort()).toEqual(["bash", "bg_kill", "bg_output", "bg_status", "bg_wait"]);
  }, 30_000);

  it("Pi refuses a bg_kill with a signal before pi-bg sees it; the task keeps running", async () => {
    live = await createLive(PILOT_CONFIG, { entry: "pilot", mode: "tui" });
    live.faux.setResponses([
      live.toolTurn(live.call("bash", { command: "sleep 3170", run_in_background: true }, "b1")),
      live.toolTurn(live.call("bg_kill", { id: "bg1", signal: "KILL" }, "k1")),
      live.text("ok"),
    ]);
    await live.session.prompt("go");
    const k = live.toolResults().find((r) => r.id === "k1")!;
    expect(k.isError).toBe(true);
    expect(k.text).toMatch(/signal|additional|must NOT have/i);
    live.faux.setResponses([live.toolTurn(live.call("bg_status", {}, "s1")), live.text("ok")]);
    await live.session.prompt("status");
    expect(live.toolResults().find((r) => r.id === "s1")!.text).toMatch(/bg1/);
  }, 30_000);

  it("a task that ends while idle starts no turn; its notice arrives once with the next prompt; its log is private", async () => {
    live = await createLive(PILOT_CONFIG, { entry: "pilot", mode: "tui" });
    live.faux.setResponses([
      live.toolTurn(live.call("bash", { command: "sleep 1; echo pilot-done", run_in_background: true }, "b1")),
      live.text("started"),
    ]);
    await live.session.prompt("go");
    const turnsBefore = live.events.filter((e) => e.type === "agent_start").length;
    await sleep(2500); // bg1 has ended while the agent is idle
    expect(live.events.filter((e) => e.type === "agent_start").length).toBe(turnsBefore);
    expect(customs(live)).toHaveLength(0);
    live.faux.setResponses([live.text("seen")]);
    await live.session.prompt("next");
    await until(() => customs(live!).length > 0, 5000, "the notice with the next prompt");
    expect(customs(live)).toHaveLength(1);
    expect(JSON.stringify(customs(live)[0])).toContain("pilot-done");
    const logRoot = join(live.root, "logs");
    const logs = readdirSync(logRoot).flatMap((d) => readdirSync(join(logRoot, d)).filter((f) => f.endsWith(".log")).map((f) => join(logRoot, d, f)));
    expect(logs.length).toBeGreaterThan(0);
    for (const f of logs) expect(statSync(f).mode & 0o777).toBe(0o600);
  }, 30_000);
});
