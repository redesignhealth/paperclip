import { describe, expect, it, vi } from "vitest";
import { createSingleFlight } from "../lib/single-flight.js";

/** A clock the test controls, so no assertion depends on wall-clock timing. */
function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, set: (value: number) => { t = value; } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("createSingleFlight", () => {
  it("skips a run while the previous one is in flight, then allows the next", async () => {
    const clock = fakeClock();
    const guard = createSingleFlight({ now: clock.now });
    const gate = deferred<void>();
    let started = 0;
    const first = guard.run(async () => {
      started += 1;
      await gate.promise;
      return "first";
    });
    expect(guard.inFlight).toBe(true);
    expect(await guard.run(async () => { started += 1; return "overlap"; }))
      .toEqual({ ran: false, inFlightMs: 0, consecutiveSkips: 1 });
    expect(started).toBe(1);
    gate.resolve();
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
    const clock = fakeClock(1000);
    const guard = createSingleFlight({ now: clock.now });
    const gate = deferred<void>();
    const first = guard.run(() => gate.promise);
    clock.set(1500);
    expect(await guard.run(async () => 1)).toEqual({ ran: false, inFlightMs: 500, consecutiveSkips: 1 });
    clock.set(2500);
    expect(await guard.run(async () => 1)).toEqual({ ran: false, inFlightMs: 1500, consecutiveSkips: 2 });
    gate.resolve();
    await first;
    expect(await guard.run(async () => 1)).toEqual({ ran: true, value: 1 });
  });

  it("releases the guard when work throws synchronously", async () => {
    const guard = createSingleFlight();
    await expect(guard.run((() => { throw new Error("sync boom"); }) as () => Promise<never>)).rejects.toThrow("sync boom");
    expect(guard.inFlight).toBe(false);
    expect(await guard.run(async () => 2)).toEqual({ ran: true, value: 2 });
  });

  describe("takeover past maxRunMs", () => {
    it("takes over from a stuck run without letting the abandoned run release the new one", async () => {
      const clock = fakeClock();
      const onTakeover = vi.fn();
      const guard = createSingleFlight({ maxRunMs: 1000, onTakeover, now: clock.now });
      const stuck = deferred<string>();
      const stuckRun = guard.run(() => stuck.promise);

      clock.set(1000);
      expect(await guard.run(async () => "no")).toMatchObject({ ran: false, inFlightMs: 1000 });
      expect(onTakeover).not.toHaveBeenCalled();

      clock.set(1001);
      const replacementGate = deferred<string>();
      const replacement = guard.run(() => replacementGate.promise);
      expect(onTakeover).toHaveBeenCalledWith({ inFlightMs: 1001 });

      // The abandoned run settling must not free the guard held by the replacement.
      stuck.resolve("stuck");
      expect(await stuckRun).toEqual({ ran: true, value: "stuck" });
      expect(guard.inFlight).toBe(true);
      // Skip counting and elapsed time are relative to the replacement, not the abandoned run.
      clock.set(1501);
      expect(await guard.run(async () => "overlap")).toEqual({ ran: false, inFlightMs: 500, consecutiveSkips: 1 });

      replacementGate.resolve("new");
      expect(await replacement).toEqual({ ran: true, value: "new" });
      expect(guard.inFlight).toBe(false);
    });

    it("resets the skip count when a replacement starts", async () => {
      const clock = fakeClock();
      const guard = createSingleFlight({ maxRunMs: 100, now: clock.now });
      const stuck = deferred<void>();
      void guard.run(() => stuck.promise);
      clock.set(50);
      expect(await guard.run(async () => 1)).toMatchObject({ ran: false, consecutiveSkips: 1 });
      expect(await guard.run(async () => 1)).toMatchObject({ ran: false, consecutiveSkips: 2 });
      clock.set(200);
      const replacement = deferred<void>();
      void guard.run(() => replacement.promise);
      clock.set(250);
      expect(await guard.run(async () => 1)).toEqual({ ran: false, inFlightMs: 50, consecutiveSkips: 1 });
    });

    it("releases the guard when the replacement run rejects", async () => {
      const clock = fakeClock();
      const guard = createSingleFlight({ maxRunMs: 10, now: clock.now });
      const stuck = deferred<void>();
      void guard.run(() => stuck.promise);
      clock.set(11);
      await expect(guard.run(async () => { throw new Error("replacement failed"); })).rejects.toThrow("replacement failed");
      expect(guard.inFlight).toBe(false);
      expect(await guard.run(async () => "after")).toEqual({ ran: true, value: "after" });
    });

    it("ignores an abandoned run that rejects later", async () => {
      const clock = fakeClock();
      const guard = createSingleFlight({ maxRunMs: 10, now: clock.now });
      const stuck = deferred<void>();
      const stuckRun = guard.run(() => stuck.promise);
      clock.set(11);
      const replacementGate = deferred<string>();
      const replacement = guard.run(() => replacementGate.promise);
      stuck.reject(new Error("late failure"));
      await expect(stuckRun).rejects.toThrow("late failure");
      expect(guard.inFlight).toBe(true);
      replacementGate.resolve("ok");
      expect(await replacement).toEqual({ ran: true, value: "ok" });
      expect(guard.inFlight).toBe(false);
    });

    it("does not stay blocked when onTakeover throws", async () => {
      const clock = fakeClock();
      const onCallbackError = vi.fn();
      const guard = createSingleFlight({
        maxRunMs: 10,
        now: clock.now,
        onTakeover: () => { throw new Error("callback failed"); },
        onCallbackError,
      });
      const stuck = deferred<void>();
      void guard.run(() => stuck.promise);
      clock.set(11);
      expect(await guard.run(async () => "recovered")).toEqual({ ran: true, value: "recovered" });
      expect(onCallbackError).toHaveBeenCalledTimes(1);
      expect(guard.inFlight).toBe(false);
    });
  });
});
