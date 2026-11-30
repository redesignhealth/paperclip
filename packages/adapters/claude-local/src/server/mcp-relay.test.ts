import { describe, expect, it } from "vitest";
import {
  buildClaudeMcpRelayRoutes,
  CLAUDE_MCP_DEFAULT_REQUEST_TIMEOUT_MS,
  CLAUDE_MCP_MAX_TOOL_TIMEOUT_MS,
  CLAUDE_MCP_RELAY_DEADLINE_MARGIN_MS,
  claudeMcpRequestTimeoutMs,
  claudeMcpToolTimeoutMs,
  selectClaudeMcpRelayServers,
} from "./mcp-relay.js";

const server = (name: string, requestTimeoutMs?: number) => ({
  name,
  url: `https://paperclip.example/api/mcp/${name}`,
  token: "secret-token",
  connectionId: name,
  allowedTools: ["a"],
  ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
});

describe("claude mcp-relay timeouts (TECH-11275)", () => {
  it("defaults to 30 s with a 60 s cap", () => {
    expect(CLAUDE_MCP_DEFAULT_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(CLAUDE_MCP_MAX_TOOL_TIMEOUT_MS).toBe(60_000);
    expect(claudeMcpRequestTimeoutMs(server("a"))).toBe(30_000);
  });

  it("lets an explicit per-server timeout win and keeps the relay deadline above it", () => {
    const { relayServers } = selectClaudeMcpRelayServers([server("a"), server("b", 60_000), server("c", 10_000)]);
    expect(claudeMcpRequestTimeoutMs(relayServers[1]!.server)).toBe(60_000);
    const deadlines = buildClaudeMcpRelayRoutes(relayServers).map((route) => route.deadlineMs);
    expect(deadlines).toEqual([
      30_000 + CLAUDE_MCP_RELAY_DEADLINE_MARGIN_MS,
      60_000 + CLAUDE_MCP_RELAY_DEADLINE_MARGIN_MS,
      10_000 + CLAUDE_MCP_RELAY_DEADLINE_MARGIN_MS,
    ]);
  });

  it("sets the client MCP_TOOL_TIMEOUT to at least the default and never above the cap", () => {
    const pick = (...ms: Array<number | undefined>) =>
      claudeMcpToolTimeoutMs(selectClaudeMcpRelayServers(ms.map((m, i) => server(`s${i}`, m))).relayServers);
    expect(pick(undefined)).toBe(30_000);
    expect(pick(10_000)).toBe(30_000);
    expect(pick(45_000)).toBe(45_000);
    expect(pick(120_000)).toBe(60_000);
  });
});
