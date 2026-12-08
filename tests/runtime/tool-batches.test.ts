import { describe, expect, it } from "vitest";
import { partitionToolBatches } from "../../src/runtime/agent-loop.js";
import type { ToolCallPart } from "../../src/runtime/llm-types.js";

const call = (
  id: string,
  name: string,
  args: Record<string, unknown> = {},
): ToolCallPart => ({ type: "toolCall", id, name, arguments: args });

describe("partitionToolBatches", () => {
  it("runs path-disjoint edits and read-only subagents concurrently, serializing the rest", () => {
    const batches = partitionToolBatches(
      [
        call("1", "edit", { path: "a.ts" }),
        call("2", "write", { path: "b.ts" }),
        call("3", "edit", { path: "a.ts" }),
        call("4", "bash", { command: "npm test" }),
        call("5", "rook_agent", { agent: "explorer" }),
        call("6", "rook_agent", { agent: "explorer" }),
        call("7", "read", { path: "c.ts" }),
      ],
      "/repo",
    );
    expect(batches.map((b) => [b.parallel, b.calls.map((c) => c.id)])).toEqual([
      [true, ["1", "2"]],
      [true, ["3"]],
      [false, ["4"]],
      [true, ["5", "6", "7"]],
    ]);
  });
});
