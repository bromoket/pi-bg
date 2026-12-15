import { describe, expect, it } from "vitest";
import type { BgConfig, NotifyLevel, TaskSummary } from "../../src/contract.js";
import { createIdAllocator } from "../../src/core/ids.js";
import { NotificationPolicy } from "../../src/core/notify-policy.js";
import { TaskRegistry } from "../../src/core/registry.js";
import { FakeClock, FakeNotificationSink } from "../fakes/index.js";

function setup(delivery: BgConfig["notify"]["delivery"], notify: NotifyLevel) {
  const clock = new FakeClock();
  const registry = new TaskRegistry({ clock, ids: createIdAllocator() });
  const sink = new FakeNotificationSink();
  const policy = new NotificationPolicy({
    clock, registry, sink,
    config: { default: notify, delivery, wake: true, batchMs: 500 },
    summarize: (task) => ({ task: { id: task.id, state: task.state } as TaskSummary, tail: ["fixture tail"] }),
  });
  registry.subscribe((task, event, applied) => policy.onTaskEvent(task, event, applied));
  const { id } = registry.create({ command: "fixture", cwd: "/", hardTimeoutMs: null, bgTimeoutMs: null, notify, startInBackground: true });
  return { clock, registry, sink, policy, id };
}

describe("background notices reserved for the next explicit prompt", () => {
  it("notifies once after a confirmed operator stop even with ordinary notices off", () => {
    const { clock, registry, sink, policy, id } = setup("steer", "off");
    registry.dispatch(id, { type: "kill_requested", cause: "command", at: 0 });
    clock.advance(500);
    expect(sink.sent).toHaveLength(0);

    registry.dispatch(id, { type: "exit", code: null, signal: "SIGTERM", at: 500 });
    policy.markAgentSaw(id); // a status read must not count as receipt of the operator notice
    expect(registry.get(id)?.notifyStatus).toBe("sent");
    clock.advance(500);
    policy.onAgentSettled(true);
    policy.onAgentSettled(true);
    expect(sink.sent).toHaveLength(1);
    expect(sink.sent[0]).toMatchObject({
      batch: { items: [{ cause: "operator_stop", task: { id, state: "killed" }, tail: [] }], redelivery: false },
      opts: { deliverAs: "nextTurn", triggerTurn: false },
    });
  });

  it("does not redeliver a completion that Escape leaves in Pi's nextTurn buffer", () => {
    const { clock, registry, sink, policy, id } = setup("nextTurn", "done");
    registry.dispatch(id, { type: "exit", code: 0, signal: null, at: 0 });
    clock.advance(500);
    expect(sink.sent).toHaveLength(1);
    policy.onAgentSettled(true);
    expect(sink.sent).toHaveLength(1);
  });
});
