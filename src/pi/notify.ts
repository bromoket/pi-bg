// Notification delivery glue (DESIGN section 9): the sendMessage sink and the ack/loss wiring (S5).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MonitorSink, NotificationSink } from "../contract.js";
import { monitorText, notificationText } from "../core/format.js";
import type { NotificationPolicy } from "../core/notify-policy.js";
import { MONITOR_TYPE, NOTIFICATION_TYPE, type MonitorDetails, type NotificationDetails } from "./runtime.js";

/** `onError` receives a failed send (for example a stale `pi` after reload); the policy has already marked the task sent. */
export function createNotificationSink(pi: ExtensionAPI, onError?: (e: unknown) => void, text: { adoptHint?: boolean } = {}): NotificationSink {
  return {
    send(batch, opts) {
      const details: NotificationDetails = { taskIds: batch.items.map((i) => i.task.id), batch };
      try {
        pi.sendMessage(
          { customType: NOTIFICATION_TYPE, content: notificationText(batch, text), display: true, details },
          // S5: nextTurn never wakes an idle agent, so triggerTurn is not passed for it.
          { deliverAs: opts.deliverAs, triggerTurn: opts.deliverAs === "nextTurn" ? false : opts.triggerTurn },
        );
      } catch (e) {
        onError?.(e);
      }
    },
  };
}

/** Same delivery rule and error path as the task sink. Monitor messages are informational: they are never acked or redelivered (the log keeps the output). */
export function createMonitorSink(pi: ExtensionAPI, onError?: (e: unknown) => void): MonitorSink {
  return {
    send(batch, opts) {
      const details: MonitorDetails = { batch };
      try {
        pi.sendMessage(
          { customType: MONITOR_TYPE, content: monitorText(batch), display: true, details },
          { deliverAs: opts.deliverAs, triggerTurn: opts.deliverAs === "nextTurn" ? false : opts.triggerTurn },
        );
      } catch (e) {
        onError?.(e);
      }
    },
  };
}

/** Ack = custom `message_end` with our type (S5); loss = `agent_settled` with aborted (policy redelivers once as nextTurn). */
export function installNotifyHandlers(pi: ExtensionAPI, notify: NotificationPolicy, onLeftoversDelivered?: (taskId: string) => void): void {
  pi.on("message_end", (event) => {
    const m = event.message as { role?: string; customType?: string; details?: Partial<NotificationDetails> };
    if (m.role === "custom" && m.customType === NOTIFICATION_TYPE && Array.isArray(m.details?.taskIds)) {
      notify.markAcked(m.details.taskIds);
      // The message reached the agent's context (not merely queued by sendMessage, which a followUp or nextTurn delivery holds back): the pids it lists were shown (#46).
      for (const i of (m.details as Partial<NotificationDetails>).batch?.items ?? []) {
        if (i.cause !== "operator_stop" && i.task.leftovers?.length) onLeftoversDelivered?.(i.task.id);
      }
    }
  });
  pi.on("agent_settled", (event) => {
    notify.onAgentSettled(event.aborted === true);
  });
}
