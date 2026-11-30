import { afterEach, describe, expect, it, vi } from "vitest";
import { advertisedToolInputSchema, callProjectTool, projectToolDefinitions } from "../services/project-tools.js";

const base = { apiUrl: "http://paperclip.test", token: "t", companyId: "c", issueId: "issue-1", agentId: "a", conversation: false };
const call = (args: Record<string, unknown>) => callProjectTool({ ...base, name: "set_task_title", arguments: args });

describe("set_task_title without an idempotency key", () => {
  afterEach(() => vi.unstubAllGlobals());
  const mockFetch = () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "issue-1", title: "T", changed: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("advertises idempotencyKey as optional while title and onlyIfProvisional stay required", () => {
    for (const mode of ["standard", "ask", "planning", "skill_test"]) {
      const tool = projectToolDefinitions(mode, true).find(t => t.name === "set_task_title")!;
      const schema = tool.inputSchema as { required: string[]; properties: Record<string, unknown> };
      expect([...schema.required].sort()).toEqual(["onlyIfProvisional", "title"]);
      expect(schema.properties).toHaveProperty("idempotencyKey");
    }
    expect(advertisedToolInputSchema("create_task", { required: ["idempotencyKey"] })).toEqual({ required: ["idempotencyKey"] });
  });

  it("accepts {title, onlyIfProvisional} and sends no key", async () => {
    const fetchMock = mockFetch();
    await expect(call({ title: "Fix sign-in redirect", onlyIfProvisional: true })).resolves.toMatchObject({ changed: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://paperclip.test/api/issues/issue-1/title");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ title: "Fix sign-in redirect", onlyIfProvisional: true });
  });

  it("passes a supplied key through unchanged", async () => {
    const fetchMock = mockFetch();
    await call({ title: "Fix", onlyIfProvisional: true, idempotencyKey: "my-key" });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ title: "Fix", onlyIfProvisional: true, idempotencyKey: "my-key" });
  });

  it("rejects a call that omits onlyIfProvisional without calling the API", async () => {
    const fetchMock = mockFetch();
    await expect(call({ title: "Fix sign-in redirect" })).rejects.toThrow(/onlyIfProvisional/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still rejects a missing title without calling the API", async () => {
    const fetchMock = mockFetch();
    await expect(call({ onlyIfProvisional: true })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
