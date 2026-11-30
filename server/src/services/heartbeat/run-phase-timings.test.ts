import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RUN_PHASE_TIMINGS_MESSAGE,
  clearRunPhaseMarks,
  computeRunPhaseTimings,
  logRunPhaseTimings,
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
      queueWaitMs: 10_000, setupMs: 5_000, podStartMs: 60_000, inPodSetupMs: 15_000,
      agentMs: 100_000, wrapUpMs: 10_000, totalMs: 200_000,
    });
  });

  it("computes local phases from columns and nulls pod phases", () => {
    const timings = computeRunPhaseTimings(
      { ...base, processStartedAt: t(12) },
      { environmentKind: "local", agentExitedAtMs: t(190).getTime() },
    );
    expect(timings).toEqual({
      queueWaitMs: 10_000, setupMs: 2_000, podStartMs: null, inPodSetupMs: null,
      agentMs: 178_000, wrapUpMs: 10_000, totalMs: 200_000,
    });
  });

  it("returns null for phases whose boundaries are missing", () => {
    const timings = computeRunPhaseTimings(
      { createdAt: t(0), startedAt: null, processStartedAt: null, finishedAt: t(30) },
      { environmentKind: "sandbox", podRequestedAtMs: t(5).getTime() },
    );
    expect(timings).toEqual({
      queueWaitMs: null, setupMs: null, podStartMs: null, inPodSetupMs: null,
      agentMs: null, wrapUpMs: null, totalMs: 30_000,
    });
  });

  it("works with no marks at all (e.g. after a server restart) and clamps negative skew", () => {
    const timings = computeRunPhaseTimings({ ...base, processStartedAt: t(5) }, undefined);
    expect(timings.setupMs).toBe(0);
    expect(timings.podStartMs).toBeNull();
    expect(timings.wrapUpMs).toBeNull();
    expect(timings.agentMs).toBe(195_000);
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
