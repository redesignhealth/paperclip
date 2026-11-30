import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../middleware/logger.js", () => ({ logger: { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import {
  createSlackUnauthorizedReply,
  slackUnauthorizedReplyActionId,
  slackUnauthorizedReplyApplies,
  slackUnauthorizedReplyText,
} from "../services/chat-channels/slack/unauthorized-reply.js";

const human = { isMe: false, isBot: false, isSystem: false } as never;
const rejected = {
  provider: "slack" as const,
  addressed: true,
  endpointAllowed: true,
  destinationAllowed: true,
  principalAllowed: false,
  author: human,
};

describe("slackUnauthorizedReplyApplies", () => {
  it("replies to an addressed message from a sender who is not authorized", () => {
    expect(slackUnauthorizedReplyApplies(rejected)).toBe(true);
  });

  it("does not reply when the sender is authorized", () => {
    expect(slackUnauthorizedReplyApplies({ ...rejected, principalAllowed: true })).toBe(false);
  });

  it.each([
    ["the message did not address the agent", { addressed: false }],
    ["the connection is not active", { endpointAllowed: false }],
    ["the destination is not enabled", { destinationAllowed: false }],
    ["the provider is not Slack", { provider: "github" as const }],
    ["the author is this app", { author: { isMe: true, isBot: true, isSystem: false } as never }],
    ["the author is a bot", { author: { isMe: false, isBot: true, isSystem: false } as never }],
    ["the author is the system", { author: { isMe: false, isBot: false, isSystem: true } as never }],
  ])("stays silent when %s", (_name, override) => {
    expect(slackUnauthorizedReplyApplies({ ...rejected, ...override })).toBe(false);
  });
});

describe("slackUnauthorizedReplyText", () => {
  it("is the fixed sentence plus the agent display name", () => {
    expect(slackUnauthorizedReplyText("Maya")).toBe(
      "Message not actioned. You are not authorized to assign tasks to Maya",
    );
  });

  it("removes characters that Slack would parse as mentions or links", () => {
    expect(slackUnauthorizedReplyText("<!channel> Maya & <@U1>")).toBe(
      "Message not actioned. You are not authorized to assign tasks to !channel Maya  @U1",
    );
  });
});

describe("replyToUnauthorizedSender", () => {
  const endpoint = { id: "endpoint-1", companyId: "company-1" } as never;
  const thread = { id: "slack:C1:1740000001.000100", post: vi.fn() } as never;
  const runtimeContext = async () => ({ credentialFingerprint: "fp", generation: 3 });

  function build(overrides: { stage?: ReturnType<typeof vi.fn>; record?: unknown } = {}) {
    const seen = new Map<string, { id: string; status: string }>();
    const stage = overrides.stage ?? vi.fn(async (_tx: unknown, input: { providerActionId: string }) => {
      const existing = seen.get(input.providerActionId);
      if (existing) return { ...existing, status: "processed" };
      const created = { id: `action-${seen.size + 1}`, status: "received" };
      seen.set(input.providerActionId, created);
      return created;
    });
    const schedule = vi.fn();
    const db = { transaction: vi.fn(async (run: (tx: unknown) => unknown) => run({})) };
    const endpointRecord = vi.fn(async () =>
      "record" in overrides ? (overrides.record as never) : ({ assignedAgentName: "Maya" } as never),
    );
    const { replyToUnauthorizedSender } = createSlackUnauthorizedReply({
      db: db as never,
      stageProviderEffect: stage as never,
      scheduleProviderEffect: schedule,
      endpointRecord,
      redactError: (error) => (error instanceof Error ? error.message : String(error)),
    });
    return { replyToUnauthorizedSender, stage, schedule, endpointRecord };
  }

  beforeEach(() => warn.mockClear());

  it("queues exactly one fixed-text reply in the sender's thread and sends it through the live thread", async () => {
    const { replyToUnauthorizedSender, stage, schedule } = build();
    await replyToUnauthorizedSender({ endpoint, thread, deliveryId: "delivery-1", resourceId: "resource-1", runtimeContext });
    expect(stage).toHaveBeenCalledTimes(1);
    expect(stage.mock.calls[0][1]).toEqual({
      endpoint,
      providerActionId: slackUnauthorizedReplyActionId("delivery-1"),
      payload: {
        version: 1,
        effect: "thread_message",
        authorizationMode: "safe_notice",
        threadId: "slack:C1:1740000001.000100",
        text: "Message not actioned. You are not authorized to assign tasks to Maya",
        settleDelivery: false,
        resourceId: "resource-1",
      },
      runtimeContext: { credentialFingerprint: "fp", generation: 3 },
    });
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith("action-1", thread);
  });

  it("does not leak the company, endpoint, delivery or reason into the message", async () => {
    const { replyToUnauthorizedSender, stage } = build();
    await replyToUnauthorizedSender({ endpoint, thread, deliveryId: "delivery-1", runtimeContext });
    const { text } = stage.mock.calls[0][1].payload;
    for (const secret of ["company-1", "endpoint-1", "delivery-1", "permitted", "linked", "sponsor"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("does not queue or send a second reply when the same message is retried", async () => {
    const { replyToUnauthorizedSender, stage, schedule } = build();
    await replyToUnauthorizedSender({ endpoint, thread, deliveryId: "delivery-1", runtimeContext });
    await replyToUnauthorizedSender({ endpoint, thread, deliveryId: "delivery-1", runtimeContext });
    expect(stage.mock.calls.map((call) => call[1].providerActionId)).toEqual([
      slackUnauthorizedReplyActionId("delivery-1"),
      slackUnauthorizedReplyActionId("delivery-1"),
    ]);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("queues a separate reply for a different rejected message", async () => {
    const { replyToUnauthorizedSender, schedule } = build();
    await replyToUnauthorizedSender({ endpoint, thread, deliveryId: "delivery-1", runtimeContext });
    await replyToUnauthorizedSender({ endpoint, thread, deliveryId: "delivery-2", runtimeContext });
    expect(schedule).toHaveBeenCalledTimes(2);
  });

  it("logs and swallows a failure to queue the reply", async () => {
    const stage = vi.fn(async () => {
      throw new Error("database unavailable");
    });
    const { replyToUnauthorizedSender, schedule } = build({ stage });
    await expect(
      replyToUnauthorizedSender({ endpoint, thread, deliveryId: "delivery-1", runtimeContext }),
    ).resolves.toBeUndefined();
    expect(schedule).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({ endpointId: "endpoint-1", error: "database unavailable" });
  });

  it("swallows a failure to resolve the runtime context", async () => {
    const { replyToUnauthorizedSender, stage } = build();
    await expect(
      replyToUnauthorizedSender({
        endpoint,
        thread,
        deliveryId: "delivery-1",
        runtimeContext: async () => {
          throw new Error("endpoint gone");
        },
      }),
    ).resolves.toBeUndefined();
    expect(stage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stays silent when the agent has no display name", async () => {
    const { replyToUnauthorizedSender, stage, schedule } = build({ record: { assignedAgentName: " " } });
    await replyToUnauthorizedSender({ endpoint, thread, deliveryId: "delivery-1", runtimeContext });
    expect(stage).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });
});
