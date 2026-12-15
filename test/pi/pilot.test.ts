// The Linux pilot entry (src/pilot.ts): the model manages its own tasks by id and nothing else.
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { notificationText, summaryText } from "../../src/core/format.js";
import piBg from "../../src/index.js";
import { registerBashTool } from "../../src/pi/bash-tool.js";
import { registerBgTools } from "../../src/pi/bg-tools.js";
import { PILOT_POLICY } from "../../src/pi/policy.js";
import piBgPilot from "../../src/pilot.js";
import { FakePi } from "../fakes/index.js";
import { w6bCtx, w6bEnv } from "./w6b-helpers.js";
import { makeHarness } from "./w6a-services.js";

const leftover = [{ pid: 4242, kind: "escaped" as const, command: "node server.js", start: "1" }];
const pilotEnv = () => {
  const env = w6bEnv();
  env.s.policy = PILOT_POLICY;
  const pi = new FakePi();
  registerBashTool(pi.asExtensionAPI(), env.s);
  registerBgTools(pi.asExtensionAPI(), env.s);
  const call = (name: string, params: Record<string, unknown>, id = "c1") => pi.callTool(name, params, { toolCallId: id, ctx: w6bCtx as never });
  return { env, pi, call };
};
const modelText = (pi: FakePi) =>
  [...pi.tools.values()].map((t) => [t.description, t.promptSnippet, ...(t.promptGuidelines ?? []), JSON.stringify(t.parameters)].join("\n")).join("\n");

describe("pilot entry", () => {
  it("offers the model bash and the status, output, wait and kill tools only", () => {
    const pi = new FakePi();
    piBgPilot(pi.asExtensionAPI());
    expect([...pi.tools.keys()].sort()).toEqual(["bash", "bg_kill", "bg_output", "bg_status", "bg_wait"]);
  });

  it("registers nothing in a subagent child, which keeps Pi's own bash", () => {
    const saved = process.env.PI_SUBAGENT_CHILD;
    process.env.PI_SUBAGENT_CHILD = "1";
    try {
      const pi = new FakePi();
      piBgPilot(pi.asExtensionAPI());
      expect([...pi.tools.keys()]).toEqual([]);
      expect(pi.commands.size).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = saved;
    }
  });

  it("the upstream entry keeps every tool (negative control)", () => {
    const pi = new FakePi();
    piBg(pi.asExtensionAPI());
    expect([...pi.tools.keys()]).toEqual(expect.arrayContaining(["bg_adopt", "bg_write", "bg_monitor"]));
  });

  it("names no missing tool, parameter or wake-up in anything the model reads", () => {
    const pi = new FakePi();
    piBgPilot(pi.asExtensionAPI());
    const all = modelText(pi);
    for (const gone of ["bg_adopt", "bg_write", "bg_monitor", "bg_timeout", "stdin", "wakes you", "Prefer ending your turn"]) expect(all).not.toContain(gone);
    expect(all).toMatch(/with the next user prompt/);
  });

  it("bg_kill takes exactly one task id: no all, no signal", () => {
    const { pi } = pilotEnv();
    const schema = pi.tools.get("bg_kill")!.parameters as Parameters<typeof Value.Check>[0];
    expect(Value.Check(schema, { id: "bg1" })).toBe(true);
    for (const bad of [{}, { all: true }, { id: "bg1", all: true }, { id: "bg1", signal: "KILL" }]) expect(Value.Check(schema, bad)).toBe(false);
  });

  const killHarness = () => {
    const h = makeHarness();
    h.s.policy = PILOT_POLICY;
    registerBgTools(h.pi.asExtensionAPI(), h.s);
    h.start("sleep 9");
    return h;
  };

  it("bg_kill of an unknown id is an error and signals nothing", async () => {
    const h = killHarness();
    await expect(h.pi.callTool("bg_kill", { id: "bg99" })).rejects.toThrow(/bg99/);
    expect(h.runner.kills).toEqual([]);
    expect(h.s.registry.get("bg1")?.state).toBe("background");
  });

  it("bg_kill of the session's own task stops it", async () => {
    const h = killHarness();
    const r = await h.pi.callTool("bg_kill", { id: "bg1" });
    expect(r.content.map((c) => (c as { text?: string }).text ?? "").join("")).toContain("Killed: bg1");
    expect(h.runner.kills).toEqual(["term"]);
  });

  it("a stale caller's stdin true is ignored: the command gets no writable stdin", async () => {
    const { env, call } = pilotEnv();
    await call("bash", { command: "repl", run_in_background: true, stdin: true });
    expect("stdin" in env.runner.started[0]!).toBe(false);
    expect(env.s.registry.get("bg1")!.spec.stdin).toBeUndefined();
  });

  it("leftover reports name kill <pid>, not bg_adopt, when adoption is not offered", () => {
    const summary = { id: "bg1", state: "exited", exitCode: 0, runtimeS: 1, totalBytes: 0, command: "x", notify: "done", notified: false, leftovers: leftover } as never;
    const status = summaryText([summary], [], undefined, { adoptHint: false });
    const note = notificationText({ items: [{ task: summary, tail: [] }], redelivery: false } as never, { adoptHint: false });
    for (const t of [status, note]) {
      expect(t).toContain("kill <pid>");
      expect(t).not.toContain("bg_adopt");
    }
    expect(summaryText([summary], [])).toContain("bg_adopt"); // upstream wording unchanged
  });
});
