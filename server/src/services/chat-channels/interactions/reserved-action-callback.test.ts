import { describe, expect, it, vi } from "vitest";
import { createChatInteractionCallbacks } from "./callbacks.js";

describe("chat action callbacks and the reserved board proposal namespace (TECH-11296)", () => {
  it("ignores a reserved-namespace Slack callback with no server-created card", async () => {
    const runtimeCallbackRecord = vi.fn();
    const db = new Proxy({}, { get: () => { throw new Error("db must not be touched"); } });
    const options = new Proxy(
      { runtimeCallbackRecord },
      { get: (target, key) => (key in target ? (target as Record<PropertyKey, unknown>)[key] : vi.fn()) },
    );
    const { handleAction } = createChatInteractionCallbacks(db as never, options as never);

    const result = await handleAction(
      {
        provider: "slack",
        endpointId: "endpoint-1",
        event: { actionId: "paperclip.board_proposal.approve", user: { userId: "U1" }, raw: {} },
      } as never,
      {} as never,
    );

    expect(result).toBeUndefined();
    expect(runtimeCallbackRecord).not.toHaveBeenCalled();
  });
});
