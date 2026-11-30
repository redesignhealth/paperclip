import { describe, expect, it } from "vitest";
import {
  classifyBridgeForwardError,
  isBridgeInfrastructureStatus,
  reportBridgeInfrastructureFailure,
  subscribeBridgeInfrastructureFailures,
} from "./bridge-infrastructure-failure.js";

const failure = { kind: "timeout", status: null, method: "POST", path: "/api/x", message: "timed out" } as const;

describe("bridge infrastructure failure listeners", () => {
  it("delivers only to the subscribed run and stops after unsubscribe", () => {
    const seen: string[] = [];
    const off = subscribeBridgeInfrastructureFailures("run-a", (f) => seen.push(f.path));
    reportBridgeInfrastructureFailure("run-a", failure);
    reportBridgeInfrastructureFailure("run-b", failure);
    off();
    reportBridgeInfrastructureFailure("run-a", failure);
    expect(seen).toEqual(["/api/x"]);
  });
  it("never lets a listener throw into the bridge", () => {
    const off = subscribeBridgeInfrastructureFailures("run-c", () => { throw new Error("boom"); });
    expect(() => reportBridgeInfrastructureFailure("run-c", failure)).not.toThrow();
    off();
  });
  it("treats only 5xx as infrastructure", () => {
    expect([200, 404, 429, 500, 503, 504].map(isBridgeInfrastructureStatus)).toEqual([false, false, false, true, true, true]);
  });
});

describe("classifyBridgeForwardError", () => {
  const never = () => false;
  const named = (name: string) => Object.assign(new Error(name), { name });
  it("records the bridge's own timeout", () => {
    expect(classifyBridgeForwardError(named("TimeoutError"), new AbortController().signal, never)).toBe("timeout");
  });
  it("does not record a caller abort (cancellation, watchdog, closed stream)", () => {
    const controller = new AbortController();
    controller.abort(named("AbortError"));
    expect(classifyBridgeForwardError(named("AbortError"), controller.signal, never)).toBeNull();
    expect(classifyBridgeForwardError(named("TimeoutError"), controller.signal, never)).toBeNull();
  });
  it("does not record an ambiguous AbortError or host capacity pressure", () => {
    expect(classifyBridgeForwardError(named("AbortError"), undefined, never)).toBeNull();
    expect(classifyBridgeForwardError(new Error("capacity"), undefined, () => true)).toBeNull();
  });
  it("records a transport error", () => {
    expect(classifyBridgeForwardError(new TypeError("fetch failed"), undefined, never)).toBe("transport_error");
  });
});
