import { describe, expect, it } from "vitest";
import { toCommsLiveList } from "../services/comms-live-list.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

function row(id: string, over: { lifecycleState?: string; status?: string; generation?: number; registered?: boolean; entry?: boolean; boardSub?: string } = {}) {
  const entry = {
    identityGeneration: over.generation,
    setup: { state: "ready" },
    binding: over.registered === false ? null : { boardAgentId: "board-1", baseSub: "x", boardSub: over.boardSub ?? null },
  };
  return {
    id,
    lifecycleState: over.lifecycleState ?? "ready",
    status: over.status ?? "idle",
    metadata: over.entry === false ? {} : { defaultMcp: { version: 1, entries: { "comms-board": entry } } },
  };
}

describe("toCommsLiveList", () => {
  it("returns [] for empty input", () => {
    expect(toCommsLiveList([])).toEqual([]);
  });
  it("maps ready to active with only sub and status", () => {
    expect(toCommsLiveList([row(A)])).toEqual([{ sub: `paperclip-agent-${A}`, status: "active" }]);
  });
  it("maps paused to active", () => {
    expect(toCommsLiveList([row(A, { lifecycleState: "paused", status: "paused" })])[0].status).toBe("active");
  });
  it("maps terminated to terminated", () => {
    expect(toCommsLiveList([row(A, { lifecycleState: "terminated", status: "terminated" })])[0].status).toBe("terminated");
  });
  it("maps rejected to terminated", () => {
    expect(toCommsLiveList([row(A, { lifecycleState: "rejected" })])[0].status).toBe("terminated");
  });
  it("uses the -r2 sub for generation 2", () => {
    expect(toCommsLiveList([row(A, { generation: 2 })])[0].sub).toBe(`paperclip-agent-${A}-r2`);
  });
  it("prefers the boardSub stored at registration over the derived one", () => {
    expect(toCommsLiveList([row(A, { generation: 2, boardSub: "paperclip-agent-legacy-key" })])[0].sub).toBe("paperclip-agent-legacy-key");
  });
  it("keeps mid-termination states active until terminated", () => {
    expect(toCommsLiveList([row(A, { lifecycleState: "terminating" }), row(B, { lifecycleState: "cleaning_up" })]).map((e) => e.status)).toEqual(["active", "active"]);
  });
  it("treats status terminated as terminated even when the lifecycle state lags", () => {
    expect(toCommsLiveList([row(A, { lifecycleState: "ready", status: "terminated" })])[0].status).toBe("terminated");
  });
  it("skips agents without a comms identity", () => {
    expect(toCommsLiveList([row(A, { entry: false }), row(B, { registered: false }), row(B)])).toEqual([
      { sub: `paperclip-agent-${B}`, status: "active" },
    ]);
  });
});
