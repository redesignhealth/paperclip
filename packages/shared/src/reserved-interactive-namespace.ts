/**
 * Reserved identifiers for server-drawn approval cards (TECH-11296).
 *
 * Approval cards with working Approve/Reject controls are drawn only by the
 * server, in the web chat and in Slack. Anything an agent authors must never be
 * able to look like one or carry a working control, so these names belong to
 * the server alone. Agent-authored content that uses them is rejected or
 * stripped. This is the single module the approval-card code imports from.
 */

/** Prefix for Slack `action_id` and `block_id` values owned by the server. */
export const RESERVED_BOARD_PROPOSAL_NAMESPACE = "paperclip.board_proposal." as const;

/** Slack `action_id` / `block_id` helper: `paperclip.board_proposal.<suffix>`. */
export function boardProposalReservedId(suffix: string): string {
  return `${RESERVED_BOARD_PROPOSAL_NAMESPACE}${suffix}`;
}

/** Interaction kind for the web chat. Agents may never create this kind. */
export const BOARD_PROPOSAL_INTERACTION_KIND = "boardProposal" as const;

/** Interaction kinds agents are denied from creating through agent-facing APIs. */
export const AGENT_DENIED_INTERACTION_KINDS: readonly string[] = [BOARD_PROPOSAL_INTERACTION_KIND];

export function isReservedInteractiveId(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim().toLowerCase().startsWith(RESERVED_BOARD_PROPOSAL_NAMESPACE)
  );
}

export function isAgentDeniedInteractionKind(kind: unknown): boolean {
  return typeof kind === "string" && AGENT_DENIED_INTERACTION_KINDS.includes(kind.trim());
}

/**
 * True when any string key or value anywhere in `value` uses the reserved
 * namespace or the reserved interaction kind as a `kind` field.
 */
export function containsReservedInteractiveName(value: unknown, depth = 0): boolean {
  if (depth > 32) return true; // pathological nesting: refuse rather than walk
  if (typeof value === "string") return isReservedInteractiveId(value);
  if (Array.isArray(value)) return value.some((item) => containsReservedInteractiveName(item, depth + 1));
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isReservedInteractiveId(key)) return true;
      if (key === "kind" && isAgentDeniedInteractionKind(item)) return true;
      if (containsReservedInteractiveName(item, depth + 1)) return true;
    }
  }
  return false;
}

const SLACK_INTERACTIVE_ELEMENT_TYPES = new Set([
  "button",
  "static_select",
  "multi_static_select",
  "external_select",
  "multi_external_select",
  "users_select",
  "multi_users_select",
  "conversations_select",
  "multi_conversations_select",
  "channels_select",
  "multi_channels_select",
  "overflow",
  "datepicker",
  "timepicker",
  "datetimepicker",
  "checkboxes",
  "radio_buttons",
  "plain_text_input",
  "rich_text_input",
  "email_text_input",
  "url_text_input",
  "number_input",
  "file_input",
  "workflow_button",
  "feedback_buttons",
  "icon_button",
]);

const SLACK_INTERACTIVE_BLOCK_TYPES = new Set(["actions", "input", "input_block"]);

function isInteractiveSlackElement(element: unknown): boolean {
  if (!element || typeof element !== "object") return false;
  const record = element as Record<string, unknown>;
  return (
    (typeof record.type === "string" && SLACK_INTERACTIVE_ELEMENT_TYPES.has(record.type)) ||
    typeof record.action_id === "string"
  );
}

/**
 * Remove every interactive element from agent-authored Slack Block Kit blocks,
 * keeping their text. `actions` and `input` blocks are dropped; interactive
 * `accessory` and `context`/`section` elements are removed; any block using a
 * reserved `block_id` is dropped. Returns the sanitised blocks. A non-array
 * input yields an empty array.
 */
export function stripInteractiveSlackBlocks(blocks: unknown): Record<string, unknown>[] {
  if (!Array.isArray(blocks)) return [];
  const out: Record<string, unknown>[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== "object") continue;
    const block = { ...(raw as Record<string, unknown>) };
    if (typeof block.type === "string" && SLACK_INTERACTIVE_BLOCK_TYPES.has(block.type)) continue;
    if (isReservedInteractiveId(block.block_id)) continue;
    if (isInteractiveSlackElement(block.accessory)) delete block.accessory;
    if (Array.isArray(block.elements)) {
      block.elements = block.elements.filter((element) => !isInteractiveSlackElement(element));
    }
    if (Array.isArray(block.fields) && block.type !== "section") delete block.fields;
    if (block.type === "section" && !block.text && !(Array.isArray(block.fields) && block.fields.length)) continue;
    if (block.type === "context" && Array.isArray(block.elements) && block.elements.length === 0) continue;
    delete block.block_id; // server-assigned ids only; agents never choose them
    out.push(block);
  }
  return out;
}

/** Strip interactive elements from agent-authored Slack legacy `attachments`. */
export function stripInteractiveSlackAttachments(attachments: unknown): Record<string, unknown>[] {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((item) => {
      const { actions: _actions, callback_id: _callbackId, blocks, ...rest } = item;
      return { ...rest, ...(blocks === undefined ? {} : { blocks: stripInteractiveSlackBlocks(blocks) }) };
    });
}

/**
 * Sanitise an agent-authored Slack message payload for chat.postMessage /
 * chat.update: strips interactive blocks and attachment actions, keeps text.
 * Server-originated messages must not pass through this.
 */
export function sanitizeAgentSlackMessage<T extends Record<string, unknown>>(message: T): T {
  const next: Record<string, unknown> = { ...message };
  const parseJson = (value: unknown) => {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  };
  const stringified = (original: unknown, cleaned: unknown) =>
    typeof original === "string" ? JSON.stringify(cleaned) : cleaned;
  if ("blocks" in next) {
    next.blocks = stringified(next.blocks, stripInteractiveSlackBlocks(parseJson(next.blocks)));
  }
  if ("attachments" in next) {
    next.attachments = stringified(next.attachments, stripInteractiveSlackAttachments(parseJson(next.attachments)));
  }
  return next as T;
}
