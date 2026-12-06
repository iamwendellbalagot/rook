import { expect, it, vi } from "vitest";
import type { SessionBranchReader as SessionManager } from "../../src/runtime/types.js";
import { createSessionHistoryTool } from "../../src/pi/session-history-tool.js";

it("searches only active-branch user, assistant, and compaction text", async () => {
  const entries = [
    {
      id: "old-user",
      type: "message",
      message: { role: "user", content: "Keep API compatibility" },
    },
    {
      id: "tool-result",
      type: "message",
      message: { role: "toolResult", content: "secret tool output" },
    },
    {
      id: "summary",
      type: "compaction",
      summary: "The API must retain compatibility.",
    },
    {
      id: "other",
      type: "custom",
      customType: "private-state",
      data: { text: "API compatibility" },
    },
  ] as unknown as ReturnType<SessionManager["getBranch"]>;
  const manager = {
    getBranch: vi.fn(() => entries),
  } as unknown as SessionManager;
  const tool = createSessionHistoryTool(() => manager);
  const result = await tool.execute(
    "call",
    { query: "API compatibility" },
    undefined,
    undefined,
    {} as never,
  );
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  expect(text).toContain("old-user");
  expect(text).toContain("summary");
  expect(text).not.toContain("tool-result");
  expect(text).not.toContain("secret tool output");
  expect(text).not.toContain("private-state");
});

it("retrieves an exact branch entry with bounded excerpt", async () => {
  const entries = [
    {
      id: "decision",
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `${"x".repeat(1000)} DECISION ${"y".repeat(1000)}`,
          },
        ],
      },
    },
  ] as unknown as ReturnType<SessionManager["getBranch"]>;
  const tool = createSessionHistoryTool(
    () => ({ getBranch: () => entries }) as unknown as SessionManager,
  );
  const result = await tool.execute(
    "call",
    { entryId: "decision" },
    undefined,
    undefined,
    {} as never,
  );
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  expect(text).toContain("DECISION");
  expect(text.length).toBeLessThan(1500);
});

it("requires a query or entry ID", async () => {
  const tool = createSessionHistoryTool(
    () => ({ getBranch: () => [] }) as unknown as SessionManager,
  );
  await expect(
    tool.execute("call", {}, undefined, undefined, {} as never),
  ).rejects.toThrow("Provide a history query or entry ID");
});
