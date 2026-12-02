import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const executeConnectorTool = vi.hoisted(() => vi.fn());
vi.mock("../services/connector-runtime.js", () => ({ executeConnectorTool }));
vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getExperimental: async () => ({ enableChatConnectors: true }) }),
}));
vi.mock("../services/connectors/slack-search-oauth.js", () => ({ slackSearchOAuthService: () => ({}) }));

import { slackToolRoutes } from "../routes/slack-tools.js";
import { errorHandler } from "../middleware/error-handler.js";
import { ToolGatewayHttpError } from "../services/tool-gateway.js";

const COMPANY = "33333333-3333-4333-8333-333333333333";
const ISSUE = "44444444-4444-4444-8444-444444444444";
const URL = `/api/companies/${COMPANY}/slack/tasks/${ISSUE}/tools`;

function build() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: Record<string, unknown> }).actor = {
      type: "agent", source: "agent_jwt", companyId: COMPANY,
      agentId: "11111111-1111-4111-8111-111111111111", runId: "22222222-2222-4222-8222-222222222222",
    };
    next();
  });
  app.use("/api", slackToolRoutes({} as Db));
  app.use(errorHandler);
  return app;
}

const call = { tool: "slack_post_message", arguments: { channel: "C123", text: "hi" } };

describe("slack task tools route: refusals", () => {
  beforeEach(() => {
    executeConnectorTool.mockReset();
  });

  it("answers a deliberate refusal with its status, message and reason code instead of a bare 500", async () => {
    executeConnectorTool.mockRejectedValue(new ToolGatewayHttpError(
      403, "This task read your direct messages, so Slack output stays in your own DM with the bot.",
      "slack_personal_dm_private", { code: "slack_personal_dm_private" },
    ));
    const res = await request(build()).post(URL).send(call).expect(403);
    expect(res.body).toEqual({
      error: "This task read your direct messages, so Slack output stays in your own DM with the bot.",
      reasonCode: "slack_personal_dm_private",
      code: "slack_personal_dm_private",
    });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("passes on approval instructions and the rate-limit delay", async () => {
    executeConnectorTool.mockRejectedValue(new ToolGatewayHttpError(409, "Tool action requires approval", "approval_required", {
      actionRequestId: "act-1", invocationId: "inv-1", instructions: "Ask the requester to approve.",
    }));
    const approval = await request(build()).post(URL).send(call).expect(409);
    expect(approval.body).toEqual({
      error: "Tool action requires approval", reasonCode: "approval_required",
      actionRequestId: "act-1", invocationId: "inv-1", instructions: "Ask the requester to approve.",
    });
    expect(approval.headers["retry-after"]).toBeUndefined();

    executeConnectorTool.mockRejectedValue(new ToolGatewayHttpError(429, "Slack rate limit reached", "slack_rate_limited", { retryAfterSeconds: 12.2 }));
    const limited = await request(build()).post(URL).send(call).expect(429);
    expect(limited.headers["retry-after"]).toBe("13");
    expect(limited.body).toMatchObject({ reasonCode: "slack_rate_limited", retryAfterSeconds: 12.2 });
  });

  it("keeps server faults generic", async () => {
    executeConnectorTool.mockRejectedValue(new ToolGatewayHttpError(502, "upstream detail", "slack_upstream_failed"));
    const res = await request(build()).post(URL).send(call).expect(500);
    expect(JSON.stringify(res.body)).not.toContain("upstream detail");
    executeConnectorTool.mockRejectedValue(new Error("boom with detail"));
    const res2 = await request(build()).post(URL).send(call).expect(500);
    expect(JSON.stringify(res2.body)).not.toContain("boom with detail");
  });

  it("returns the tool result on success", async () => {
    executeConnectorTool.mockResolvedValue({ ok: true, ts: "1.2" });
    const res = await request(build()).post(URL).send(call).expect(200);
    expect(res.body).toEqual({ ok: true, ts: "1.2" });
  });
});
