import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMMS_BOARD_ADMIN_TOKEN_ENV,
  COMMS_BOARD_MCP_URL_ENV,
  COMMS_BOARD_OWNERSHIP_API_TOKEN_ENV,
  COMMS_BOARD_OWNERSHIP_API_URL_ENV,
  archiveCatalogAgentForPaperclipAgent,
} from "../services/comms-board-provisioner-client.js";
import { archiveCatalogAgentOnTerminate } from "../services/agent-catalog-archive.js";
import { logger } from "../middleware/logger.js";
import { BOARD_ADMIN_TOKEN, BOARD_URL, OWNERSHIP_TOKEN, OWNERSHIP_URL, clientConfig } from "./helpers/comms-board-downstream.js";

const AGENT_ID = "11111111-2222-4333-8444-555555555555";
const SUB = `paperclip-agent-${AGENT_ID}`;
const CATALOG_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LOOKUP_URL = `${OWNERSHIP_URL}/catalog/agents?binding_type=paperclip_agent&external_id=${AGENT_ID}`;
const ARCHIVE_URL = `${OWNERSHIP_URL}/catalog/agents/${CATALOG_ID}/archive`;
const ENV = {
  [COMMS_BOARD_MCP_URL_ENV]: BOARD_URL,
  [COMMS_BOARD_ADMIN_TOKEN_ENV]: BOARD_ADMIN_TOKEN,
  [COMMS_BOARD_OWNERSHIP_API_URL_ENV]: OWNERSHIP_URL,
  [COMMS_BOARD_OWNERSHIP_API_TOKEN_ENV]: OWNERSHIP_TOKEN,
};

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const row = (status: string) => ({
  agent_id: CATALOG_ID, status, platform: "paperclip", bindings: { paperclip_agent: [{ external_id: AGENT_ID, attributes: {}, created_at: "2026-11-30T00:00:00Z" }] },
});
const page = (status: string) => json(200, { data: [row(status)], has_more: false });

function fakeFetch(...replies: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected call");
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return { impl, calls };
}

describe("archiveCatalogAgentForPaperclipAgent", () => {
  it("looks up the comms sub, then archives with the ownership token", async () => {
    const { impl, calls } = fakeFetch(page("active"), json(200, { agent_id: CATALOG_ID, status: "archived" }));
    await expect(archiveCatalogAgentForPaperclipAgent(clientConfig, { agentId: AGENT_ID }, impl)).resolves.toEqual({ outcome: "archived" });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([["GET", LOOKUP_URL], ["POST", ARCHIVE_URL]]);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).authorization)).toEqual([
      `Bearer ${OWNERSHIP_TOKEN}`, `Bearer ${OWNERSHIP_TOKEN}`,
    ]);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ reason: "Paperclip agent terminated" });
    expect(calls[0]!.init.redirect).toBe("error");
  });

  it("reports already when the catalog agent is archived, without a POST", async () => {
    const { impl, calls } = fakeFetch(page("archived"));
    await expect(archiveCatalogAgentForPaperclipAgent(clientConfig, { agentId: AGENT_ID }, impl)).resolves.toEqual({ outcome: "already" });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["catalog off (404)", [json(404)], { outcome: "not_applicable", reason: "catalog_off" }],
    ["lookup scope missing (403)", [json(403)], { outcome: "not_applicable", reason: "catalog_rejected" }],
    ["archive scope missing (403)", [page("active"), json(403)], { outcome: "not_applicable", reason: "catalog_rejected" }],
    ["retired or exempt (422)", [page("active"), json(422)], { outcome: "not_applicable", reason: "catalog_refused" }],
    ["unknown sub", [json(200, { data: [], has_more: false })], { outcome: "not_applicable", reason: "catalog_agent_unknown" }],
    ["lookup 500", [json(500)], { outcome: "failed", reason: "registry_failed" }],
    ["archive 500", [page("active"), json(500)], { outcome: "failed", reason: "registry_failed" }],
    ["network error", [new Error("connect ECONNREFUSED")], { outcome: "failed", reason: "registry_failed" }],
    ["two matches", [json(200, { data: [row("active"), row("active")] })], { outcome: "failed", reason: "catalog_ambiguous" }],
    ["archive reply not archived", [page("active"), json(200, { agent_id: CATALOG_ID, status: "active" })], { outcome: "failed", reason: "registry_failed" }],
    ["reply for another agent", [json(200, { data: [{ ...row("active"), bindings: { paperclip_agent: [{ external_id: "other", attributes: {}, created_at: "2026-11-30T00:00:00Z" }] } }] })], { outcome: "failed", reason: "catalog_mismatch" }],
    ["reply on another platform", [json(200, { data: [{ ...row("active"), platform: "slack" }] })], { outcome: "failed", reason: "catalog_mismatch" }],
    ["malformed lookup", [json(200, { data: [{ ...row("active"), agent_id: "nope" }] })], { outcome: "failed", reason: "registry_failed" }],
  ])("%s", async (_name, replies, expected) => {
    const { impl } = fakeFetch(...(replies as Response[]));
    await expect(archiveCatalogAgentForPaperclipAgent(clientConfig, { agentId: AGENT_ID }, impl)).resolves.toEqual(expected);
  });

  it("makes no HTTP call for an invalid sub", async () => {
    const { impl } = fakeFetch();
    await expect(archiveCatalogAgentForPaperclipAgent(clientConfig, { agentId: "../x" }, impl)).resolves.toEqual({
      outcome: "not_applicable", reason: "invalid_subject",
    });
    expect(impl).not.toHaveBeenCalled();
  });
});

describe("archiveCatalogAgentOnTerminate", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let info: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    info = vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it("archives by Paperclip agent id regardless of comms binding", async () => {
    const { impl, calls } = fakeFetch(page("active"), json(200, { agent_id: CATALOG_ID, status: "archived" }));
    await archiveCatalogAgentOnTerminate({ id: AGENT_ID }, { env: ENV, fetchImpl: impl });
    expect(calls.map((c) => c.url)).toEqual([LOOKUP_URL, ARCHIVE_URL]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("makes no call without provisioner config", async () => {
    const { impl } = fakeFetch();
    await archiveCatalogAgentOnTerminate({ id: AGENT_ID }, { env: {}, fetchImpl: impl });
    expect(impl).not.toHaveBeenCalled();
  });

  it.each([
    ["500", [json(500, { detail: OWNERSHIP_TOKEN })]],
    ["network error", [new Error(`boom ${OWNERSHIP_TOKEN}`)]],
    ["403", [page("active"), json(403, { detail: OWNERSHIP_TOKEN })]],
  ])("resolves and warns without leaking the token on %s", async (_name, replies) => {
    const { impl } = fakeFetch(...(replies as Array<Response | Error>));
    await expect(archiveCatalogAgentOnTerminate({ id: AGENT_ID }, { env: ENV, fetchImpl: impl })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(OWNERSHIP_TOKEN);
  });

  it("logs at info, not warn, when no catalog agent is linked", async () => {
    const { impl } = fakeFetch(json(200, { data: [], has_more: false }));
    await archiveCatalogAgentOnTerminate({ id: AGENT_ID }, { env: ENV, fetchImpl: impl });
    expect(info).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("stays silent when the catalog is off", async () => {
    const { impl } = fakeFetch(json(404));
    await archiveCatalogAgentOnTerminate({ id: AGENT_ID }, { env: ENV, fetchImpl: impl });
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});
