import { describe, expect, it } from "vitest";
import {
  PAPERCLIP_TOOL_MAX_TIMEOUT_MS,
  sandboxBridgeMcpRelayPath,
  sanitizeMcpServerKey,
} from "@paperclipai/adapter-utils/sandbox-bridge-relay";
import {
  buildPiMcpConfig,
  buildPiMcpRelayRoutes,
  PI_MCP_DEFAULT_REQUEST_TIMEOUT_MS,
  PI_MCP_RELAY_DEADLINE_MARGIN_MS,
  piMcpRequestTimeoutMs,
  resolvePiMcpAdapterPath,
  selectPiMcpRelayServers,
} from "./mcp-config.js";

const server = (name: string, connectionId: string, allowedTools: string[] = ["a"]) => ({
  name,
  url: `https://paperclip.example/api/mcp/${connectionId}`,
  token: "secret-token",
  connectionId,
  allowedTools,
});

describe("pi mcp-config", () => {
  it("defaults the request timeout to 30 s, lets an explicit one win, and keeps the relay deadline above it", () => {
    expect(PI_MCP_DEFAULT_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(piMcpRequestTimeoutMs(server("A", "c1"))).toBe(30_000);
    const explicit = { ...server("B", "c2"), requestTimeoutMs: PAPERCLIP_TOOL_MAX_TIMEOUT_MS };
    expect(piMcpRequestTimeoutMs(explicit)).toBe(60_000);
    const { relayServers } = selectPiMcpRelayServers([server("A", "c1"), explicit]);
    expect(buildPiMcpRelayRoutes(relayServers).map((r) => r.deadlineMs)).toEqual([
      30_000 + PI_MCP_RELAY_DEADLINE_MARGIN_MS,
      60_000 + PI_MCP_RELAY_DEADLINE_MARGIN_MS,
    ]);
  });

  it("derives unique keys and fails closed on empty allowlists", () => {
    const { relayServers, skipped } = selectPiMcpRelayServers([
      server("Linear", "c1"),
      server("Linear", "c2"),
      server("Empty", "c3", []),
    ]);
    expect(relayServers.map((entry) => entry.key)).toEqual(["linear", "linear_c2"]);
    expect(skipped).toEqual(["Empty"]);
  });

  it("builds a config with placeholders only", () => {
    const { relayServers } = selectPiMcpRelayServers([server("Argus", "c1", ["x", "y", "x"])]);
    const config = buildPiMcpConfig(relayServers);
    expect(JSON.stringify(config)).not.toContain("secret-token");
    expect(config).toEqual({
      mcpServers: {
        argus: {
          url: "${PAPERCLIP_API_URL}/paperclip-relay/mcp/argus",
          headers: { Authorization: "Bearer ${PAPERCLIP_API_KEY}" },
          auth: false,
          lifecycle: "lazy",
          requestTimeoutMs: 30_000,
          includeTools: ["x", "y"],
          exposeResources: false,
        },
      },
    });
  });

  it("registers host-held tokens on relay routes with a deadline margin", () => {
    const { relayServers } = selectPiMcpRelayServers([server("Argus", "c1")]);
    expect(buildPiMcpRelayRoutes(relayServers)).toEqual([
      {
        path: "/paperclip-relay/mcp/argus",
        upstreamUrl: "https://paperclip.example/api/mcp/c1",
        token: "secret-token",
        deadlineMs: 35_000,
        label: "Argus",
      },
    ]);
  });

  it("numbers keys that still collide after the connection-id suffix", () => {
    const { relayServers } = selectPiMcpRelayServers([server("A", "c1"), server("A", "c1"), server("A", "c1")]);
    expect(relayServers.map((entry) => entry.key)).toEqual(["a", "a_c1", "a_c1_2"]);
    expect(sanitizeMcpServerKey("!!!", "", new Set())).toBe("mcp_server");
    expect(sandboxBridgeMcpRelayPath("x")).toBe("/paperclip-relay/mcp/x");
  });

  it("resolves the extension path with an env override", () => {
    expect(resolvePiMcpAdapterPath({})).toBe("/opt/pi-mcp-adapter/node_modules/pi-mcp-adapter/index.ts");
    expect(resolvePiMcpAdapterPath({ PAPERCLIP_PI_MCP_ADAPTER_PATH: " /x/index.ts " })).toBe("/x/index.ts");
  });
});
