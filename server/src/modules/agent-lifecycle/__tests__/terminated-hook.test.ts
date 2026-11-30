import { describe, expect, it, vi } from "vitest";
import { createLifecycleWorker } from "../application/worker.js";
import type { LifecycleAgent, LifecycleDriver, LifecycleStore } from "../application/ports.js";

const claimed = (state: string) => ({ id: "agent", companyId: "company", lifecycleState: state, lifecycleVersion: 1,
  lifecycleRequiredPluginIds: [], lifecycleError: null,
  lifecycleOperation: { id: "op", hostComplete: true, completedPluginIds: [], attempts: 1 } }) as unknown as LifecycleAgent;

async function run(from: string, to: string, onTerminated: () => Promise<void>) {
  const store = { get: vi.fn(), claim: vi.fn().mockResolvedValueOnce(claimed(from)).mockResolvedValue(null),
    renew: vi.fn().mockResolvedValue(true), setRequiredPlugins: vi.fn(), completeHost: vi.fn(), completePlugin: vi.fn(),
    defer: vi.fn(), change: vi.fn().mockResolvedValue(claimed(to)), pending: vi.fn() } satisfies LifecycleStore;
  const driver = { requiredPluginIds: vi.fn(), runHost: vi.fn(), runPlugin: vi.fn(), onTerminated } satisfies LifecycleDriver;
  const worker = createLifecycleWorker(store, driver, vi.fn());
  await worker.process("agent");
  await worker.stop();
}

describe("onTerminated hook", () => {
  it("runs once when cleaning_up completes into terminated", async () => {
    const hook = vi.fn().mockResolvedValue(undefined);
    await run("cleaning_up", "terminated", hook);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0]![0]).toMatchObject({ lifecycleState: "terminated" });
  });

  it("does not run when the agent becomes ready", async () => {
    const hook = vi.fn().mockResolvedValue(undefined);
    await run("verifying", "ready", hook);
    expect(hook).not.toHaveBeenCalled();
  });

  it("swallows a hook failure", async () => {
    await expect(run("cleaning_up", "terminated", vi.fn().mockRejectedValue(new Error("boom")))).resolves.toBeUndefined();
  });
});
