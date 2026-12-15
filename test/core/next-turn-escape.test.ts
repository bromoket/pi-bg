import { describe, expect, it } from "vitest";
import type { TaskSummary } from "../../src/contract.js";
import { createIdAllocator } from "../../src/core/ids.js";
import { NotificationPolicy } from "../../src/core/notify-policy.js";
import { TaskRegistry } from "../../src/core/registry.js";
import { FakeClock, FakeNotificationSink } from "../fakes/index.js";

// With delivery nextTurn, Pi keeps a sent notice in its next-turn buffer, and Escape (clearQueue then abort) does not clear
// that buffer. Redelivering it after the aborted turn would put the same notice in front of the next prompt twice.
function setup(delivery: "steer" | "nextTurn") {
  const clock = new FakeClock();
  const registry = new TaskRegistry({ clock, ids: createIdAllocator() });
  const sink = new FakeNotificationSink();
  const policy = new NotificationPolicy({
    clock, registry, sink,
    config: { default: "done", delivery, wake: delivery !== "nextTurn", batchMs: 500 },
    summarize: (task) => ({ task: { id: task.id, state: task.state } as TaskSummary, tail: ["fixture tail"] }),
  });
  registry.subscribe((task, event, applied) => policy.onTaskEvent(task, event, applied));
  const { id } = registry.create({ command: "fixture", cwd: "/", hardTimeoutMs: null, bgTimeoutMs: null, notify: "done", startInBackground: true });
  return { clock, registry, sink, policy, id };
}

describe("an interrupted turn and notices held for the next prompt", () => {
  it("nextTurn: an aborted turn does not send the held notice again", () => {
    const { clock, registry, sink, policy, id } = setup("nextTurn");
    registry.dispatch(id, { type: "exit", code: 0, signal: null, at: 0 });
    clock.advance(500);
    expect(sink.sent).toHaveLength(1);
    policy.onAgentSettled(true);
    expect(sink.sent).toHaveLength(1);
  });

  it("nextTurn: once acknowledged, the notice is never sent again", () => {
    const { clock, registry, sink, policy, id } = setup("nextTurn");
    registry.dispatch(id, { type: "exit", code: 0, signal: null, at: 0 });
    clock.advance(500);
    policy.markAcked([id]);
    policy.onAgentSettled(true);
    expect(sink.sent).toHaveLength(1);
    expect(registry.get(id)?.notifyStatus).toBe("acked");
  });

  it("steer (negative control): a notice lost to Escape is still redelivered once", () => {
    const { clock, registry, sink, policy, id } = setup("steer");
    registry.dispatch(id, { type: "exit", code: 0, signal: null, at: 0 });
    clock.advance(500);
    policy.onAgentSettled(true);
    policy.onAgentSettled(true);
    expect(sink.sent).toHaveLength(2);
    expect(sink.sent[1]!.batch.redelivery).toBe(true);
  });
});
