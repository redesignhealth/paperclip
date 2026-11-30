import { describe, expect, it, vi } from "vitest";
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
    expect(await guard.run(async () => { started += 1; return "overlap"; })).toEqual({ ran: false, inFlightMs: 0, consecutiveSkips: 1 });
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

  it("counts consecutive skips and reports how long the blocking run has been in flight", async () => {
    let t = 1000;
    const guard = createSingleFlight({ now: () => t });
    let release!: () => void;
    const first = guard.run(() => new Promise<void>((resolve) => { release = resolve; }));
    t = 1500;
    expect(await guard.run(async () => 1)).toEqual({ ran: false, inFlightMs: 500, consecutiveSkips: 1 });
    t = 2500;
    expect(await guard.run(async () => 1)).toEqual({ ran: false, inFlightMs: 1500, consecutiveSkips: 2 });
    release();
    await first;
    expect(await guard.run(async () => 1)).toEqual({ ran: true, value: 1 });
  });

  it("releases the guard when work throws synchronously", async () => {
    const guard = createSingleFlight();
    await expect(guard.run((() => { throw new Error("sync boom"); }) as () => Promise<never>)).rejects.toThrow("sync boom");
    expect(guard.inFlight).toBe(false);
    expect(await guard.run(async () => 2)).toEqual({ ran: true, value: 2 });
  });

  it("takes over from a run stuck past maxRunMs without letting the abandoned run release the new one", async () => {
    let t = 0;
    const onTakeover = vi.fn();
    const guard = createSingleFlight({ maxRunMs: 1000, onTakeover, now: () => t });
    let releaseStuck!: () => void;
    const stuck = guard.run(() => new Promise<string>((resolve) => { releaseStuck = () => resolve("stuck"); }));

    t = 1000;
    expect(await guard.run(async () => "no")).toMatchObject({ ran: false });
    expect(onTakeover).not.toHaveBeenCalled();

    t = 1001;
    let releaseNew!: () => void;
    const replacement = guard.run(() => new Promise<string>((resolve) => { releaseNew = () => resolve("new"); }));
    expect(onTakeover).toHaveBeenCalledWith({ inFlightMs: 1001 });

    // The abandoned run settling must not free the guard held by the replacement.
    releaseStuck();
    expect(await stuck).toEqual({ ran: true, value: "stuck" });
    expect(guard.inFlight).toBe(true);
    expect(await guard.run(async () => "overlap")).toMatchObject({ ran: false });

    releaseNew();
    expect(await replacement).toEqual({ ran: true, value: "new" });
    expect(guard.inFlight).toBe(false);
  });
});
