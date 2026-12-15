// Linux pilot entry (bromoket/pi-bg, branch bromo): pi-bg with the restricted model surface of PILOT_POLICY.
// Operator limits (next-turn notices without wake, task and log caps) come from pi-bg.json.
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piBg from "./index.js";
import { PILOT_POLICY } from "./pi/policy.js";

export default function piBgPilot(pi: ExtensionAPI): void {
  // A pi-subagents child keeps Pi's own bash: nothing is registered there.
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  // Pi names this file as the owner of the bash tool, so it is the path pi-bg recognizes as its own.
  piBg(pi, PILOT_POLICY, fileURLToPath(import.meta.url));
}
