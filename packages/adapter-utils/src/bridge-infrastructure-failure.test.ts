import { describe, expect, it } from "vitest";
import {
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
