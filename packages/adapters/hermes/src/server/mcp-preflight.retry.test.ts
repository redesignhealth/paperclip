import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";

// Scripted tools/list behaviour per connection attempt: a delay in ms (then ok) or "hang".
const script: Array<number | "hang"> = [];
let attempts = 0;

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    async connect() {}
    async close() {}
    async listTools() {
      const step = script[attempts++] ?? 0;
      if (step === "hang") return new Promise(() => {});
      await new Promise((resolve) => setTimeout(resolve, step));
      return { tools: [{ name: "assigned_list" }] };
    }
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class {},
  StreamableHTTPError: class extends Error {},
}));

import {
  HERMES_MCP_PREFLIGHT_TIMEOUT_MS,
  preflightHermesMcpServers,
  resolveHermesMcpPreflightTimeoutMs,
} from "./mcp-preflight.js";

const server: AdapterRuntimeMcpServer = {
  name: "Paperclip assigned",
  url: "http://127.0.0.1:1/mcp",
  token: "t",
  connectionId: "conn-1",
  allowedTools: ["assigned_list"],
};

function run(timeoutMs?: number) {
  return preflightHermesMcpServers([server], ["paperclip_assigned"], timeoutMs ? { timeoutMs } : {});
}

describe("preflightHermesMcpServers slow-server tolerance", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    script.length = 0;
    attempts = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("defaults to a 30s per-attempt limit", () => {
    expect(HERMES_MCP_PREFLIGHT_TIMEOUT_MS).toBe(30_000);
    expect(resolveHermesMcpPreflightTimeoutMs({})).toBe(30_000);
    expect(resolveHermesMcpPreflightTimeoutMs({ PAPERCLIP_HERMES_MCP_PREFLIGHT_TIMEOUT_MS: "5000" })).toBe(5000);
    expect(resolveHermesMcpPreflightTimeoutMs({ PAPERCLIP_HERMES_MCP_PREFLIGHT_TIMEOUT_MS: "junk" })).toBe(30_000);
  });

  it("passes a server that answers after 25s (previously aborted at 10s)", async () => {
    script.push(25_000);
    const pending = run();
    await vi.advanceTimersByTimeAsync(25_000);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(attempts).toBe(1);
  });

  it("passes when the first attempt times out and the retry succeeds", async () => {
    script.push("hang", 100);
    const pending = run();
    await vi.advanceTimersByTimeAsync(30_000 + 100);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
  });

  it("fails with a clear message after two timeouts, and does not retry a third time", async () => {
    script.push("hang", "hang", 0);
    const pending = run();
    await vi.advanceTimersByTimeAsync(45_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(attempts).toBe(2);
    expect(result.failures[0]).toMatchObject({ serverKey: "paperclip_assigned", code: "timeout" });
    expect(result.failures[0]!.message).toBe(
      "MCP server 'paperclip_assigned' did not respond to tools/list in time (2 attempts of 30s and 15s)",
    );
  });

  it("bounds the worst case at the 45s total budget (clearly under the 60s stop wait)", async () => {
    script.push("hang", "hang");
    let done = false;
    const pending = run().then((r) => ((done = true), r));
    await vi.advanceTimersByTimeAsync(44_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).ok).toBe(false);
  });

  it("skips the retry when an override leaves no budget for it", async () => {
    script.push("hang", "hang");
    const pending = run(50_000);
    await vi.advanceTimersByTimeAsync(50_000);
    const result = await pending;
    expect(attempts).toBe(1);
    expect(result.failures[0]!.message).toBe(
      "MCP server 'paperclip_assigned' did not respond to tools/list in time",
    );
  });

  it("formats sub-second limits in milliseconds", async () => {
    script.push("hang", "hang");
    const pending = run(300);
    await vi.advanceTimersByTimeAsync(600);
    expect((await pending).failures[0]!.message).toBe(
      "MCP server 'paperclip_assigned' did not respond to tools/list in time (2 attempts of 300ms each)",
    );
  });

  it("falls back to the default for 0, 0.5 and negative overrides, and clamps above the cap", () => {
    const k = "PAPERCLIP_HERMES_MCP_PREFLIGHT_TIMEOUT_MS";
    for (const v of ["0", "0.5", "-5", "-0.5", ""]) {
      expect(resolveHermesMcpPreflightTimeoutMs({ [k]: v })).toBe(30_000);
    }
    expect(resolveHermesMcpPreflightTimeoutMs({ [k]: "1.9" })).toBe(1);
    expect(resolveHermesMcpPreflightTimeoutMs({ [k]: "999999" })).toBe(120_000);
  });
});
