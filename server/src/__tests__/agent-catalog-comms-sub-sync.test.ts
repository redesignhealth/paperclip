import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMMS_BOARD_ADMIN_TOKEN_ENV,
  COMMS_BOARD_MCP_URL_ENV,
  COMMS_BOARD_OWNERSHIP_API_TOKEN_ENV,
  COMMS_BOARD_OWNERSHIP_API_URL_ENV,
  syncCatalogCommsSubForPaperclipAgent,
} from "../services/comms-board-provisioner-client.js";
import { syncCatalogCommsSub } from "../services/agent-catalog-archive.js";
import { logger } from "../middleware/logger.js";
import { BOARD_ADMIN_TOKEN, BOARD_URL, OWNERSHIP_TOKEN, OWNERSHIP_URL, clientConfig } from "./helpers/comms-board-downstream.js";

const AGENT_ID = "11111111-2222-4333-8444-555555555555";
const SUB = `paperclip-agent-${AGENT_ID}`;
const SUB_R1 = `${SUB}-r1`;
const CATALOG_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LOOKUP_URL = `${OWNERSHIP_URL}/catalog/agents?binding_type=paperclip_agent&external_id=${AGENT_ID}`;
const PUT_URL = `${OWNERSHIP_URL}/catalog/agents/${CATALOG_ID}/bindings/comms_sub`;
const ENV = {
  [COMMS_BOARD_MCP_URL_ENV]: BOARD_URL,
  [COMMS_BOARD_ADMIN_TOKEN_ENV]: BOARD_ADMIN_TOKEN,
  [COMMS_BOARD_OWNERSHIP_API_URL_ENV]: OWNERSHIP_URL,
  [COMMS_BOARD_OWNERSHIP_API_TOKEN_ENV]: OWNERSHIP_TOKEN,
};

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const link = (external_id: string) => ({ external_id, attributes: {}, created_at: "2026-11-30T00:00:00Z" });
const row = (commsSub?: string) => ({
  agent_id: CATALOG_ID, status: "active", platform: "paperclip",
  bindings: { paperclip_agent: [link(AGENT_ID)], ...(commsSub ? { comms_sub: [link(commsSub)] } : {}) },
});
const page = (commsSub?: string) => json(200, { data: [row(commsSub)], has_more: false });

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

describe("syncCatalogCommsSubForPaperclipAgent", () => {
  it("looks up by paperclip agent id, then PUTs the current sub", async () => {
    const { impl, calls } = fakeFetch(page(SUB), json(200, row(SUB_R1)));
    await expect(syncCatalogCommsSubForPaperclipAgent(clientConfig, { agentId: AGENT_ID, boardSub: SUB_R1 }, impl)).resolves.toEqual({ outcome: "synced" });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([["GET", LOOKUP_URL], ["PUT", PUT_URL]]);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).authorization)).toEqual([
      `Bearer ${OWNERSHIP_TOKEN}`, `Bearer ${OWNERSHIP_TOKEN}`,
    ]);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ external_id: SUB_R1 });
  });

  it("reports synced when the agent had no comms_sub yet", async () => {
    const { impl } = fakeFetch(page(), json(200, row(SUB)));
    await expect(syncCatalogCommsSubForPaperclipAgent(clientConfig, { agentId: AGENT_ID, boardSub: SUB }, impl)).resolves.toEqual({ outcome: "synced" });
  });

  it("reports already when the catalog already holds the sub", async () => {
    const { impl } = fakeFetch(page(SUB), json(200, row(SUB)));
    await expect(syncCatalogCommsSubForPaperclipAgent(clientConfig, { agentId: AGENT_ID, boardSub: SUB }, impl)).resolves.toEqual({ outcome: "already" });
  });

  it.each([
    ["catalog off (404)", [json(404)], { outcome: "not_applicable", reason: "catalog_off" }],
    ["lookup scope missing (403)", [json(403)], { outcome: "not_applicable", reason: "catalog_rejected" }],
    ["put scope missing (403)", [page(SUB), json(403)], { outcome: "failed", reason: "catalog_write_refused" }],
    ["put route missing (404)", [page(SUB), json(404)], { outcome: "failed", reason: "catalog_write_refused" }],
    ["unknown agent", [json(200, { data: [], has_more: false })], { outcome: "not_applicable", reason: "catalog_agent_unknown" }],
    ["sub held by another agent (409)", [page(SUB), json(409)], { outcome: "failed", reason: "catalog_conflict" }],
    ["blank or unknown rejected (422)", [page(SUB), json(422)], { outcome: "failed", reason: "registry_failed" }],
    ["put 500", [page(SUB), json(500)], { outcome: "failed", reason: "registry_failed" }],
    ["lookup 500", [json(500)], { outcome: "failed", reason: "registry_failed" }],
    ["network error", [new Error("connect ECONNREFUSED")], { outcome: "failed", reason: "registry_failed" }],
  ])("%s", async (_name, replies, expected) => {
    const { impl } = fakeFetch(...(replies as Array<Response | Error>));
    await expect(syncCatalogCommsSubForPaperclipAgent(clientConfig, { agentId: AGENT_ID, boardSub: SUB }, impl)).resolves.toEqual(expected);
  });

  it.each([
    ["another agent", { ...row(SUB), bindings: { paperclip_agent: [link("other")] } }],
    ["another platform", { ...row(SUB), platform: "slack" }],
  ])("fails with catalog_mismatch and sends no PUT for %s", async (_name, data) => {
    const { impl, calls } = fakeFetch(json(200, { data: [data] }));
    await expect(syncCatalogCommsSubForPaperclipAgent(clientConfig, { agentId: AGENT_ID, boardSub: SUB }, impl)).resolves.toEqual({
      outcome: "failed", reason: "catalog_mismatch",
    });
    expect(calls.map((c) => c.init.method)).toEqual(["GET"]);
  });

  it("makes no HTTP call for an invalid agent id", async () => {
    const { impl } = fakeFetch();
    await expect(syncCatalogCommsSubForPaperclipAgent(clientConfig, { agentId: "../x", boardSub: SUB }, impl)).resolves.toEqual({
      outcome: "not_applicable", reason: "invalid_subject",
    });
    expect(impl).not.toHaveBeenCalled();
  });
});

describe("syncCatalogCommsSub", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let info: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    info = vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it("sends the -rN sub of a re-issued agent", async () => {
    const { impl, calls } = fakeFetch(page(SUB), json(200, row(SUB_R1)));
    await expect(syncCatalogCommsSub({ id: AGENT_ID, boardSub: SUB_R1 }, { env: ENV, fetchImpl: impl })).resolves.toBeUndefined();
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ external_id: SUB_R1 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("makes no call without provisioner config or without a sub", async () => {
    const { impl } = fakeFetch();
    await syncCatalogCommsSub({ id: AGENT_ID, boardSub: SUB }, { env: {}, fetchImpl: impl });
    await syncCatalogCommsSub({ id: AGENT_ID, boardSub: null }, { env: ENV, fetchImpl: impl });
    expect(impl).not.toHaveBeenCalled();
  });

  it.each([
    ["500", [json(500, { detail: OWNERSHIP_TOKEN })]],
    ["network error", [new Error(`boom ${OWNERSHIP_TOKEN}`)]],
    ["409", [page(SUB), json(409, { detail: OWNERSHIP_TOKEN })]],
    ["catalog mismatch", [json(200, { data: [{ ...row(SUB), platform: "slack" }] })]],
  ])("resolves and warns once without leaking the token on %s", async (_name, replies) => {
    const { impl } = fakeFetch(...(replies as Array<Response | Error>));
    await expect(syncCatalogCommsSub({ id: AGENT_ID, boardSub: SUB }, { env: ENV, fetchImpl: impl })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(OWNERSHIP_TOKEN);
  });

  it.each([
    ["403", [json(403, { detail: OWNERSHIP_TOKEN })]],
    ["404", [json(404)]],
    ["unknown agent", [json(200, { data: [], has_more: false })]],
  ])("skips quietly (no warn, at most one info) on %s", async (_name, replies) => {
    const { impl } = fakeFetch(...(replies as Array<Response | Error>));
    await syncCatalogCommsSub({ id: AGENT_ID, boardSub: SUB }, { env: ENV, fetchImpl: impl });
    expect(warn).not.toHaveBeenCalled();
    expect(info.mock.calls.length).toBeLessThanOrEqual(1);
    expect(JSON.stringify(info.mock.calls)).not.toContain(OWNERSHIP_TOKEN);
  });
});
