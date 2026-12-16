import { describe, expect, it } from "vitest";
import { createIdentify, mapLimit } from "../../src/adapters/proc-scan.js";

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
