import { describe, expect, it } from "vitest";
import { createSingleFlight } from "../lib/single-flight.js";

describe("createSingleFlight", () => {
  it("skips a run while the previous one is in flight, then allows the next", async () => {
    const guard = createSingleFlight();
    let release!: () => void;
    let started = 0;
    const first = guard.run(async () => {
      started += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      return "first";
    });
    expect(guard.inFlight).toBe(true);
    expect(await guard.run(async () => { started += 1; return "overlap"; })).toEqual({ ran: false });
    expect(started).toBe(1);
    release();
    expect(await first).toEqual({ ran: true, value: "first" });
    expect(guard.inFlight).toBe(false);
    expect(await guard.run(async () => "second")).toEqual({ ran: true, value: "second" });
  });

  it("releases the guard when the work rejects", async () => {
    const guard = createSingleFlight();
    await expect(guard.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(guard.inFlight).toBe(false);
    expect(await guard.run(async () => 1)).toEqual({ ran: true, value: 1 });
  });
});
