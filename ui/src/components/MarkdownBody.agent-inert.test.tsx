// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../context/ThemeContext";
import { MarkdownBody } from "./MarkdownBody";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children: React.ReactNode; to: string } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
}));
vi.mock("../api/issues", () => ({ issuesApi: { get: vi.fn() } }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) flushSync(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

function render(markdown: string) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  flushSync(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <MarkdownBody>{markdown}</MarkdownBody>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}

const INTERACTIVE = "button, form, select, textarea, script, iframe, object, embed";

describe("agent-authored markdown renders inert in the web chat", () => {
  it("does not render raw HTML buttons or forms as elements", () => {
    const node = render(
      [
        '<button type="button" data-action-id="paperclip.board_proposal.approve">Approve</button>',
        "",
        '<form action="/api/approve" method="post"><input type="submit" value="Approve"></form>',
        "",
        '<script>alert(1)</script><iframe src="https://example.com"></iframe>',
      ].join("\n"),
    );
    expect(node.querySelector(INTERACTIVE)).toBeNull();
    expect(node.querySelector("input[type=submit]")).toBeNull();
    expect(node.querySelector("[data-action-id]")).toBeNull();
  });

  it("strips script-bearing link targets", () => {
    const node = render(
      "[Approve](javascript:alert(1)) [Approve2](data:text/html,<script>alert(1)</script>) [Approve3](vbscript:msgbox(1))",
    );
    const hrefs = Array.from(node.querySelectorAll("a")).map((a) => a.getAttribute("href") ?? "");
    expect(hrefs.some((href) => /^(javascript|data|vbscript):/i.test(href))).toBe(false);
  });

  it("renders task-list checkboxes disabled", () => {
    const node = render("- [ ] Approve\n- [x] Reject");
    const inputs = Array.from(node.querySelectorAll("input"));
    expect(inputs.length).toBe(2);
    expect(inputs.every((input) => input.disabled && input.type === "checkbox")).toBe(true);
  });

  it("does not render reserved-namespace markup as a control", () => {
    const node = render("`paperclip.board_proposal.approve` [Approve](paperclip.board_proposal.approve)");
    expect(node.querySelector(INTERACTIVE)).toBeNull();
  });
});
