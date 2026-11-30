import { describe, expect, it } from "vitest";
import {
  BridgeDeadlineAbortError,
  classifyBridgeForwardError,
  isBridgeCallerAbort,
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
  it("does not record a caller cancellation (closed stream, run cancellation)", () => {
    const controller = new AbortController();
    controller.abort();
    expect(isBridgeCallerAbort(controller.signal)).toBe(true);
    expect(classifyBridgeForwardError(named("AbortError"), controller.signal, never)).toBeNull();
    expect(classifyBridgeForwardError(named("TimeoutError"), controller.signal, never)).toBeNull();
    const withReason = new AbortController();
    withReason.abort(new Error("run cancelled"));
    expect(classifyBridgeForwardError(new Error("run cancelled"), withReason.signal, never)).toBeNull();
  });
  it("records a bridge deadline abort, which arrives on the caller signal", () => {
    // The file bridge worker aborts the handler's signal when its route
    // deadline or request timeout fires; that is the timeout this PR records.
    const controller = new AbortController();
    const reason = new BridgeDeadlineAbortError("Bridge route deadline of 45000ms elapsed");
    controller.abort(reason);
    expect(isBridgeCallerAbort(controller.signal)).toBe(false);
    expect(classifyBridgeForwardError(reason, controller.signal, never)).toBe("timeout");
    // fetch rejects with the signal's reason, but a wrapped error still classifies by the signal.
    expect(classifyBridgeForwardError(named("AbortError"), controller.signal, never)).toBe("timeout");
  });
  it("still skips host capacity pressure on a deadline abort", () => {
    const controller = new AbortController();
    controller.abort(new BridgeDeadlineAbortError("deadline"));
    expect(classifyBridgeForwardError(new Error("capacity"), controller.signal, () => true)).toBeNull();
  });
  it("does not record an ambiguous AbortError or host capacity pressure", () => {
    expect(classifyBridgeForwardError(named("AbortError"), undefined, never)).toBeNull();
    expect(classifyBridgeForwardError(new Error("capacity"), undefined, () => true)).toBeNull();
  });
  it("records a transport error", () => {
    expect(classifyBridgeForwardError(new TypeError("fetch failed"), undefined, never)).toBe("transport_error");
  });
});
