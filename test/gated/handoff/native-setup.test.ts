import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLive, skipReason, until, type Live } from "../support/harness.js";

const skip = skipReason("native-setup");
let live: Live | undefined;
afterEach(async () => {
  try { await live?.cleanup(); } finally { live = undefined; vi.unstubAllEnvs(); }
});

function readFixture(path: string): string {
  try { return readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

describe.skipIf(!!skip)("native setup for both managed Bash launch modes", () => {
  it("exports the same session and model identity in the same working directory", async () => {
    vi.stubEnv("PI_SESSION_ID", "outer-fixture-session");
    vi.stubEnv("PI_PROVIDER", "outer-fixture-provider");
    vi.stubEnv("PI_MODEL", "outer-fixture-model");
    live = await createLive({ notify: { default: "off" } });
    const l = live;
    const print = `printf '%s\\n' "$PI_SESSION_ID" "$PI_PROVIDER" "$PI_MODEL" "$PWD"`;
    l.faux.setResponses([
      l.toolTurn(
        l.call("bash", { command: `${print} > foreground.txt` }, "fg"),
        l.call("bash", { command: `${print} > background.txt`, run_in_background: true }, "bg"),
      ),
      l.text("started"),
    ]);
    await l.session.prompt("go");
    const foreground = join(l.cwd, "foreground.txt");
    const background = join(l.cwd, "background.txt");
    await until(() => [foreground, background].every((f) => readFixture(f).split("\n").length >= 5), 3000, "both environment fixtures");
    const model = l.faux.getModel();
    const expected = [l.session.sessionManager.getSessionId(), model.provider, model.id, l.cwd, ""].join("\n");
    expect(readFixture(foreground)).toBe(expected);
    expect(readFixture(background)).toBe(expected);
  }, 15_000);
});
