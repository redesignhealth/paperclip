import type { Author, Thread } from "chat";
import type { Db } from "@paperclipai/db";
import { logger } from "../../../middleware/logger.js";
import type { createProviderEffects, ProviderEffectTarget } from "../provider-effects.js";
import type { EndpointRecord, EndpointRow, LifecycleRuntimeFence } from "../runtime-types.js";

export function slackUnauthorizedReplyText(agentName: string): string {
  const name = agentName.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
  return `Message not actioned. You are not authorized to assign tasks to ${name}`;
}

export function slackUnauthorizedReplyApplies(input: {
  provider: EndpointRow["provider"];
  addressed: boolean;
  endpointAllowed: boolean;
  destinationAllowed: boolean;
  principalAllowed: boolean;
  author: Pick<Author, "isMe" | "isBot" | "isSystem">;
}): boolean {
  return (
    input.provider === "slack" &&
    input.addressed &&
    input.endpointAllowed &&
    input.destinationAllowed &&
    !input.principalAllowed &&
    !input.author.isMe &&
    input.author.isBot !== true &&
    !input.author.isSystem
  );
}

export function slackUnauthorizedReplyActionId(deliveryId: string): string {
  return `provider_effect:slack_unauthorized_reply:${deliveryId}`;
}

type SlackUnauthorizedReplyOptions = {
  db: Db;
  stageProviderEffect: ReturnType<typeof createProviderEffects>["stageProviderEffect"];
  scheduleProviderEffect: (actionId: string, liveTarget?: ProviderEffectTarget) => void;
  endpointRecord: (endpointId: string) => Promise<Pick<EndpointRecord, "assignedAgentName"> | null>;
  redactError: (error: unknown) => string;
};

export function createSlackUnauthorizedReply(options: SlackUnauthorizedReplyOptions) {
  async function replyToUnauthorizedSender(input: {
    endpoint: EndpointRow;
    thread: Pick<Thread, "id" | "isDM"> & ProviderEffectTarget;
    userId: string;
    deliveryId: string;
    resourceId?: string | null;
    runtimeContext: () => Promise<LifecycleRuntimeFence>;
  }): Promise<void> {
    try {
      const record = await options.endpointRecord(input.endpoint.id);
      const agentName = record?.assignedAgentName?.trim();
      if (!agentName) return;
      const text = slackUnauthorizedReplyText(agentName);
      const runtimeContext = await input.runtimeContext();
      const effect = await options.db.transaction((tx) =>
        options.stageProviderEffect(tx, {
          endpoint: input.endpoint,
          providerActionId: slackUnauthorizedReplyActionId(input.deliveryId),
          payload: {
            version: 1,
            effect: "ephemeral_message",
            authorizationMode: "safe_notice",
            threadId: input.thread.id,
            userId: input.userId,
            text,
            ...(input.thread.isDM ? { fallbackText: text } : {}),
            settleDelivery: false,
            ...(input.resourceId ? { resourceId: input.resourceId } : {}),
          },
          runtimeContext,
        }),
      );
      if (effect?.status === "received") {
        options.scheduleProviderEffect(effect.id, input.thread);
      }
    } catch (error) {
      logger.warn(
        { endpointId: input.endpoint.id, error: options.redactError(error) },
        "slack unauthorized-sender reply could not be queued",
      );
    }
  }
  return { replyToUnauthorizedSender };
}
