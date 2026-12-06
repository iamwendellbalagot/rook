import { describe, expect, it } from "vitest";
import { CircuitBreaker } from "plyth-core";
import { ExtensionRunner } from "../../src/runtime/extension-runner.js";
import { createCircuitBreakerExtension } from "../../src/runtime/gateway-helpers.js";

const mockCtx = {
  cwd: "/workspace",
  sessionId: "test-session",
  sessionManager: { getSessionId: () => "test-session" },
  ui: { setStatus: () => {} },
};

describe("Rook PLYTH v2 circuit breaker extension", () => {
  it("flags post-failure escape hatches on edit tool_result and resets on passing bash test", async () => {
    const runner = new ExtensionRunner();
    const trips: string[] = [];
    runner.register(
      createCircuitBreakerExtension(process.cwd(), {
        breaker: new CircuitBreaker(),
        onTrip: (verdict) => trips.push(verdict.state),
      }),
    );

    const failResult = await runner.emitToolResult(
      {
        type: "tool_result",
        toolCallId: "bash-1",
        toolName: "bash",
        input: { command: "pnpm typecheck" },
        content: [{ type: "text", text: "error TS2322: incompatible types" }],
        isError: true,
      },
      mockCtx,
    );
    expect(failResult.content).toHaveLength(1);

    const editResult = await runner.emitToolResult(
      {
        type: "tool_result",
        toolCallId: "edit-1",
        toolName: "edit",
        input: { path: "src/client.ts", newText: "return value as any;" },
        details: {
          diff: [
            "diff --git a/src/client.ts b/src/client.ts",
            "--- a/src/client.ts",
            "+++ b/src/client.ts",
            "@@ -10,1 +10,1 @@",
            "-return value;",
            "+return value as any;",
          ].join("\n"),
          firstChangedLine: 10,
        },
        content: [
          {
            type: "text",
            text: "Successfully applied 1 edit to src/client.ts.",
          },
        ],
        isError: false,
      },
      mockCtx,
    );

    expect(trips).toEqual(["hard_trip"]);
    expect(editResult.content).toHaveLength(2);
    expect(
      editResult.content[1]?.type === "text" && editResult.content[1].text,
    ).toContain("as any");

    const passResult = await runner.emitToolResult(
      {
        type: "tool_result",
        toolCallId: "bash-2",
        toolName: "bash",
        input: { command: "pnpm typecheck" },
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      mockCtx,
    );
    expect(passResult.content).toHaveLength(1);
  });
});
