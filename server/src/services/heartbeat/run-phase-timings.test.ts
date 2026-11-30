import { readFileSync } from "node:fs";
import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_TRACKED_RUNS,
  RUN_PHASE_MARKS_TTL_MS,
  RUN_PHASE_TIMINGS_MESSAGE,
  clearRunPhaseMarks,
  computeRunPhaseTimings,
  environmentKindFromDriver,
  environmentKindFromTarget,
  logRunPhaseTimings,
  markRunEnvironmentKindFromTarget,
  markRunPhase,
  peekRunPhaseMarks,
} from "./run-phase-timings.js";

const t = (s: number) => new Date(Date.UTC(2026, 10, 29, 12, 0, 0) + s * 1000);
const base = { createdAt: t(0), startedAt: t(10), processStartedAt: null, finishedAt: t(200) };

describe("computeRunPhaseTimings", () => {
  it("computes every phase for a sandbox run", () => {
    const timings = computeRunPhaseTimings(
      { ...base, processStartedAt: t(999) /* pod clock; ignored in favor of the mark */ },
      {
        environmentKind: "sandbox",
        podRequestedAtMs: t(15).getTime(),
        podReadyAtMs: t(75).getTime(),
        agentStartedAtMs: t(90).getTime(),
        agentExitedAtMs: t(190).getTime(),
      },
    );
    expect(timings).toEqual({
      queueWaitMs: 10_000, setupMs: 5_000, podStartMs: 60_000, podWaitMs: 60_000, inPodSetupMs: 15_000,
      agentMs: 100_000, wrapUpMs: 10_000, totalMs: 200_000,
    });
  });

  it("computes local phases from columns and nulls pod phases", () => {
    const timings = computeRunPhaseTimings(
      { ...base, processStartedAt: t(12) },
      { environmentKind: "local", agentExitedAtMs: t(190).getTime() },
    );
    expect(timings).toEqual({
      queueWaitMs: 10_000, setupMs: 2_000, podStartMs: null, podWaitMs: null, inPodSetupMs: null,
      agentMs: 178_000, wrapUpMs: 10_000, totalMs: 200_000,
    });
  });

  it("returns null for phases whose boundaries are missing", () => {
    const timings = computeRunPhaseTimings(
      { createdAt: t(0), startedAt: null, processStartedAt: null, finishedAt: t(30) },
      { environmentKind: "sandbox", podRequestedAtMs: t(5).getTime() },
    );
    expect(timings).toEqual({
      queueWaitMs: null, setupMs: null, podStartMs: null, podWaitMs: 25_000, inPodSetupMs: null,
      agentMs: null, wrapUpMs: null, totalMs: 30_000,
    });
  });

  it("works with no marks at all (e.g. after a server restart) and clamps negative skew", () => {
    const timings = computeRunPhaseTimings({ ...base, processStartedAt: t(9.6) }, undefined);
    expect(timings.setupMs).toBe(0);
    expect(timings.podStartMs).toBeNull();
    expect(timings.wrapUpMs).toBeNull();
    expect(timings.agentMs).toBe(190_400);
  });
});

describe("timing edge cases", () => {
  it("reports a provisioning failure: kind known, podStartMs null, podWaitMs is the time waited", () => {
    const timings = computeRunPhaseTimings(
      { ...base, finishedAt: t(130) },
      { environmentKind: "sandbox", podRequestedAtMs: t(14).getTime() },
    );
    expect(timings.podStartMs).toBeNull();
    expect(timings.podWaitMs).toBe(116_000);
    expect(timings.setupMs).toBe(4_000);
  });

  it("returns null (not 0) for a clearly inverted pair, 0 for small skew", () => {
    expect(computeRunPhaseTimings({ ...base, processStartedAt: t(9.5) }, undefined).setupMs).toBe(0);
    expect(computeRunPhaseTimings({ ...base, processStartedAt: t(3) }, undefined).setupMs).toBeNull();
  });
});

describe("environment kind", () => {
  it("distinguishes ssh from sandbox and local", () => {
    expect(environmentKindFromTarget({ kind: "remote", transport: "sandbox" })).toBe("sandbox");
    expect(environmentKindFromTarget({ kind: "remote", transport: "ssh" })).toBe("ssh");
    expect(environmentKindFromTarget({ kind: "local" })).toBe("local");
    expect(environmentKindFromTarget(null)).toBe("local");
    expect(environmentKindFromDriver("plugin")).toBe("sandbox");
    expect(environmentKindFromDriver("ssh")).toBe("ssh");
    expect(environmentKindFromDriver("local")).toBe("local");
    expect(environmentKindFromDriver("other")).toBeNull();
  });

  it("an ssh run gets no pod phases", () => {
    const timings = computeRunPhaseTimings(
      { ...base, processStartedAt: t(12) },
      { environmentKind: "ssh", podRequestedAtMs: t(11).getTime(), podReadyAtMs: t(12).getTime() },
    );
    expect(timings.podStartMs).toBeNull();
    expect(timings.podWaitMs).toBeNull();
    expect(timings.setupMs).toBe(2_000);
  });
});

describe("markRunPhase", () => {
  beforeEach(() => clearRunPhaseMarks("run-k"));
  it("keeps the first value with keepExisting and overwrites otherwise", () => {
    markRunPhase("run-k", { agentStartedAtMs: 1 });
    markRunPhase("run-k", { agentStartedAtMs: 2 }, { keepExisting: true });
    expect(peekRunPhaseMarks("run-k")?.agentStartedAtMs).toBe(1);
    markRunPhase("run-k", { agentStartedAtMs: 3 });
    expect(peekRunPhaseMarks("run-k")?.agentStartedAtMs).toBe(3);
  });
});

describe("markRunEnvironmentKindFromTarget", () => {
  beforeEach(() => clearRunPhaseMarks("run-e"));
  it("a null/undefined target never downgrades a recorded sandbox kind", () => {
    markRunPhase("run-e", { environmentKind: "sandbox" });
    markRunEnvironmentKindFromTarget("run-e", null);
    markRunEnvironmentKindFromTarget("run-e", undefined);
    expect(peekRunPhaseMarks("run-e")?.environmentKind).toBe("sandbox");
  });
  it("a null target defaults to local only when nothing is recorded", () => {
    markRunEnvironmentKindFromTarget("run-e", null);
    expect(peekRunPhaseMarks("run-e")?.environmentKind).toBe("local");
  });
  it("a concrete target overrides the recorded kind", () => {
    markRunPhase("run-e", { environmentKind: "local" });
    markRunEnvironmentKindFromTarget("run-e", { kind: "remote", transport: "sandbox" });
    expect(peekRunPhaseMarks("run-e")?.environmentKind).toBe("sandbox");
  });
});

describe("run mark pruning", () => {
  it("expires entries older than the TTL when any run is marked", () => {
    markRunPhase("prune-old", { adapterType: "x" }, { nowMs: 1_000 });
    markRunPhase("prune-new", { adapterType: "y" }, { nowMs: 1_000 + RUN_PHASE_MARKS_TTL_MS + 1 });
    expect(peekRunPhaseMarks("prune-old")).toBeUndefined();
    expect(peekRunPhaseMarks("prune-new")).toBeDefined();
    clearRunPhaseMarks("prune-new");
  });
  it("keeps entries within the TTL and bounds the map size", () => {
    markRunPhase("prune-0", { adapterType: "x" }, { nowMs: 1_000 });
    for (let i = 1; i <= MAX_TRACKED_RUNS; i++) markRunPhase(`prune-${i}`, { adapterType: "x" }, { nowMs: 2_000 });
    expect(peekRunPhaseMarks("prune-0")).toBeUndefined();
    expect(peekRunPhaseMarks(`prune-${MAX_TRACKED_RUNS}`)).toBeDefined();
    for (let i = 1; i <= MAX_TRACKED_RUNS; i++) clearRunPhaseMarks(`prune-${i}`);
  });
});

describe("per-attempt marks", () => {
  const source = readFileSync(new URL("./workspace-preparation.ts", import.meta.url), "utf8");
  it("preparation resets the run's marks before recording the first mark of a pass", () => {
    const reset = source.indexOf("clearRunPhaseMarks(run.id);");
    const first = source.indexOf("markRunPhase(run.id, {\n    adapterType");
    if (reset === -1) throw new Error("clearRunPhaseMarks(run.id) not found in workspace-preparation.ts");
    if (first === -1) throw new Error("first markRunPhase marker not found in workspace-preparation.ts");
    expect(reset).toBeLessThan(first);
  });
  it("a second pass does not inherit the first pass's agent start mark", () => {
    markRunPhase("run-att", { podRequestedAtMs: 1, agentStartedAtMs: 5 }, { keepExisting: true });
    clearRunPhaseMarks("run-att");
    markRunPhase("run-att", { podRequestedAtMs: 100 });
    markRunPhase("run-att", { agentStartedAtMs: 150 }, { keepExisting: true });
    expect(peekRunPhaseMarks("run-att")).toMatchObject({ podRequestedAtMs: 100, agentStartedAtMs: 150 });
    clearRunPhaseMarks("run-att");
  });
});

describe("dispatch path instrumentation guard", () => {
  const source = readFileSync(new URL("./runtime-execution.ts", import.meta.url), "utf8");
  it("onTaskDispatched is synchronous and never writes process_started_at (watchdog baseline)", () => {
    const startMarker = "onTaskDispatched: () => {";
    const endMarker = "runnerExecutionTarget: executionTarget";
    const start = source.indexOf(startMarker);
    if (start === -1) throw new Error(`guard start marker not found in runtime-execution.ts: ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    if (end === -1) throw new Error(`guard end marker not found after start marker in runtime-execution.ts: ${endMarker}`);
    const body = source.slice(start, end);
    expect(body).not.toMatch(/await|async|processStartedAt|db\./);
    expect(body).toContain("keepExisting: true");
  });
  it("no heartbeat timing code writes process_started_at outside the spawn persistence", () => {
    const timing = readFileSync(new URL("./run-phase-timings.ts", import.meta.url), "utf8");
    expect(timing).not.toMatch(/\.update\(/);
  });
});

describe("logRunPhaseTimings", () => {
  beforeEach(() => clearRunPhaseMarks("run-1"));
  const run = {
    id: "run-1", companyId: "co", agentId: "ag", status: "succeeded",
    contextSnapshot: { wakeReason: "issue_assigned", prompt: "secret prompt" },
    ...base,
  } as never;
  const db = {} as Db;

  it("emits one line with ids, enums and numbers only, and releases marks", async () => {
    const log = { info: vi.fn() };
    markRunPhase("run-1", { adapterType: "codex_local", environmentKind: "local" });
    await logRunPhaseTimings(db, run, { log });
    expect(log.info).toHaveBeenCalledTimes(1);
    const [fields, message] = log.info.mock.calls[0];
    expect(message).toBe(RUN_PHASE_TIMINGS_MESSAGE);
    expect(fields).toMatchObject({
      runId: "run-1", companyId: "co", agentId: "ag", adapterType: "codex_local",
      environmentKind: "local", wakeReason: "issue_assigned", status: "succeeded",
      queueWaitMs: 10_000, totalMs: 200_000,
    });
    expect(JSON.stringify(fields)).not.toContain("secret prompt");
    expect(peekRunPhaseMarks("run-1")).toBeUndefined();
  });

  it("never throws when the logger fails", async () => {
    const log = { info: vi.fn(() => { throw new Error("boom"); }) };
    markRunPhase("run-1", { adapterType: "codex_local" });
    await expect(logRunPhaseTimings(db, run, { log })).resolves.toBeUndefined();
  });
});
