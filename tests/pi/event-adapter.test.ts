import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { adaptPiEvent } from "../../src/pi/event-adapter.js";

const piEvent = (event: object): AgentSessionEvent =>
  event as AgentSessionEvent;

describe("Pi event adapter", () => {
  it("counts assistant attempts without exposing thinking content", () => {
    expect(
      adaptPiEvent(
        piEvent({ type: "message_start", message: { role: "assistant" } }),
      ),
    ).toEqual([{ type: "model_request_started" }]);
    expect(
      adaptPiEvent(
        piEvent({ type: "message_start", message: { role: "user" } }),
      ),
    ).toEqual([]);
  });

  it("labels inspection actions and reports categorized failures without raw output", () => {
    expect(
      adaptPiEvent(
        piEvent({
          type: "tool_execution_start",
          toolCallId: "git",
          toolName: "rook_inspect",
          args: { action: "show" },
        }),
      ),
    ).toEqual([
      {
        type: "tool_started",
        id: "git",
        name: "rook_inspect",
        summary: "show",
      },
    ]);
    const events = adaptPiEvent(
      piEvent({
        type: "tool_execution_end",
        toolCallId: "git",
        toolName: "rook_inspect",
        isError: true,
        result: {
          content: [
            { type: "text", text: "fatal: invalid object HEAD:private-name" },
          ],
        },
      }),
    );
    expect(events).toEqual([
      {
        type: "tool_finished",
        id: "git",
        status: "error",
        error: "Revision or file was not found.",
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("private-name");
  });
  it("maps text deltas and authoritative assistant messages", () => {
    expect(
      adaptPiEvent(
        piEvent({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "partial" },
        }),
      ),
    ).toEqual([{ type: "text_delta", text: "partial" }]);

    expect(
      adaptPiEvent(
        piEvent({
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "final answer" },
              { type: "thinking", thinking: "private reasoning" },
            ],
            usage: { input: 12, output: 4 },
            stopReason: "stop",
          },
        }),
      ),
    ).toEqual([
      { type: "message_complete", text: "final answer", stopReason: "stop" },
      {
        type: "usage",
        inputTokens: 12,
        outputTokens: 4,
        stopReason: "stop",
      },
    ]);
    const cached = adaptPiEvent(
      piEvent({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "cached" }],
          usage: { input: 12, output: 4, cacheRead: 100, cacheWrite: 20 },
          stopReason: "stop",
        },
      }),
    ).find((event) => event.type === "usage");
    expect(cached).toEqual(
      expect.objectContaining({ type: "usage", inputTokens: 132 }),
    );
  });

  it("maps tool lifecycle and redacts credentials in write previews", () => {
    expect(
      adaptPiEvent(
        piEvent({
          type: "tool_execution_start",
          toolCallId: "tool-1",
          toolName: "write",
          args: {
            path: "src/index.ts",
            content: "const k = 'sk-abcdefghijklmnopqrstuvwx';\nexport {};",
          },
        }),
      ),
    ).toEqual([
      {
        type: "tool_started",
        id: "tool-1",
        name: "write",
        summary: "src/index.ts",
        diff: "+ const k = '[redacted token]';\n+ export {};",
        addedLines: 2,
        truncated: false,
      },
    ]);
    expect(
      adaptPiEvent(
        piEvent({
          type: "tool_execution_end",
          toolCallId: "tool-1",
          toolName: "write",
          result: { content: "sensitive" },
          isError: true,
        }),
      ),
    ).toEqual([{ type: "tool_finished", id: "tool-1", status: "error" }]);
  });

  it("shows the bash command and bounded, redacted output", () => {
    const started = adaptPiEvent(
      piEvent({
        type: "tool_execution_start",
        toolCallId: "bash-1",
        toolName: "bash",
        args: {
          command:
            "curl -H 'Authorization: Bearer abc.def.ghi' https://x  &&  pnpm test",
        },
      }),
    );
    expect(started).toEqual([
      expect.objectContaining({
        type: "tool_started",
        summary: expect.stringContaining("pnpm test"),
        detail: expect.stringMatching(/^\$ curl .*pnpm test$/),
      }),
    ]);
    expect(JSON.stringify(started)).not.toContain("abc.def.ghi");

    const lines = Array.from({ length: 130 }, (_, index) => `line ${index}`);
    const finished = adaptPiEvent(
      piEvent({
        type: "tool_execution_end",
        toolCallId: "bash-1",
        toolName: "bash",
        durationMs: 42,
        isError: false,
        result: {
          content: [{ type: "text", text: `\x1b[31m${lines.join("\n")}` }],
        },
      }),
    );
    expect(finished).toEqual([
      expect.objectContaining({
        type: "tool_finished",
        status: "ok",
        durationMs: 42,
        truncated: true,
      }),
    ]);
    const output = (finished[0] as { output: string }).output;
    expect(output.startsWith("line 0\n")).toBe(true);
    expect(output.split("\n")).toHaveLength(120);
    expect(output).not.toContain("\x1b");
  });

  it("reports edit diffs with line counts", () => {
    expect(
      adaptPiEvent(
        piEvent({
          type: "tool_execution_end",
          toolCallId: "edit-1",
          toolName: "edit",
          isError: false,
          result: {
            content: [{ type: "text", text: "Applied" }],
            details: { diff: "-3 old line\n+3 new line\n+4 extra\n 5 same" },
          },
        }),
      ),
    ).toEqual([
      expect.objectContaining({
        type: "tool_finished",
        status: "ok",
        diff: "-3 old line\n+3 new line\n+4 extra\n 5 same",
        addedLines: 2,
        removedLines: 1,
      }),
    ]);
    const succeeded = adaptPiEvent(
      piEvent({
        type: "tool_execution_end",
        toolCallId: "edit-1",
        toolName: "edit",
        isError: false,
        result: {
          content: [{ type: "text", text: "Applied" }],
          details: { diff: "+1 new" },
        },
      }),
    )[0] as { output?: string };
    expect(succeeded.output).toBeUndefined();
  });

  it("keeps edit error text visible", () => {
    const failed = adaptPiEvent(
      piEvent({
        type: "tool_execution_end",
        toolCallId: "edit-2",
        toolName: "edit",
        isError: true,
        result: { content: [{ type: "text", text: "old text not found" }] },
      }),
    )[0] as { status: string; output?: string };
    expect(failed.status).toBe("error");
    expect(failed.output).toBe("old text not found");
  });

  it("summarizes search tools by pattern and location", () => {
    expect(
      adaptPiEvent(
        piEvent({
          type: "tool_execution_start",
          toolCallId: "grep-1",
          toolName: "grep",
          args: { pattern: "useState", path: "src" },
        }),
      ),
    ).toEqual([
      expect.objectContaining({
        summary: "useState in src",
        detail: expect.stringContaining('"pattern": "useState"'),
      }),
    ]);
  });

  it("hides internal checklist tool lifecycle events", () => {
    expect(
      adaptPiEvent(
        piEvent({
          type: "tool_execution_start",
          toolCallId: "todo-1",
          toolName: "rook_todo",
          args: { tasks: [] },
        }),
      ),
    ).toEqual([]);
    expect(
      adaptPiEvent(
        piEvent({
          type: "tool_execution_end",
          toolCallId: "todo-1",
          toolName: "rook_todo",
          result: { content: [] },
          isError: false,
        }),
      ),
    ).toEqual([]);
  });

  it("preserves cancellation as an aborted settlement", () => {
    expect(
      adaptPiEvent(piEvent({ type: "agent_settled", aborted: true })),
    ).toEqual([{ type: "run_settled", aborted: true }]);
  });
});
