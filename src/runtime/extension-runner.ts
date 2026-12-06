import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleResult,
  AgentSettledEvent,
  BeforeAgentStartEvent,
  BeforeAgentStartResult,
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionEventHandler,
  ExtensionEventMap,
  ExtensionEventName,
  InlineExtension,
  SessionLifecycleEvent,
  ToolCallEvent,
  ToolCallResult,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  ToolResultEvent,
  ToolResultOverride,
  TurnEndEvent,
} from "./types.js";
import type { RookMessage } from "./llm-types.js";

/**
 * Deterministic in-process runner for Rook's inline extensions / middleware.
 * Replaces Pi's ExtensionRunner without loading third-party executable files.
 */
export class ExtensionRunner {
  private readonly handlers = new Map<ExtensionEventName, unknown[]>();

  register(extension: InlineExtension): void {
    const api: ExtensionAPI = {
      on: <K extends ExtensionEventName>(
        event: K,
        handler: ExtensionEventHandler<K>,
      ) => {
        const list = this.handlers.get(event) ?? [];
        list.push(handler);
        this.handlers.set(event, list);
        return () => {
          const current = this.handlers.get(event);
          if (!current) return;
          const idx = current.indexOf(handler);
          if (idx !== -1) current.splice(idx, 1);
        };
      },
    };
    if (typeof extension === "function") {
      extension(api);
    } else {
      extension.factory(api);
    }
  }

  registerAll(extensions: readonly InlineExtension[]): void {
    for (const ext of extensions) this.register(ext);
  }

  private getHandlers<K extends ExtensionEventName>(
    event: K,
  ): readonly ExtensionEventHandler<K>[] {
    return (this.handlers.get(event) ??
      []) as unknown as ExtensionEventHandler<K>[];
  }

  async emitSessionLifecycle(
    type: SessionLifecycleEvent["type"],
    ctx: ExtensionContext,
  ): Promise<void> {
    const event: SessionLifecycleEvent = { type };
    for (const handler of this.getHandlers(type)) {
      await handler(event, ctx);
    }
  }

  async emitBeforeAgentStart(
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ): Promise<{
    systemPrompt: string;
    messages: NonNullable<BeforeAgentStartResult["message"]>[];
  }> {
    let systemPrompt = event.systemPrompt;
    const messages: NonNullable<BeforeAgentStartResult["message"]>[] = [];
    for (const handler of this.getHandlers("before_agent_start")) {
      const result = await handler({ ...event, systemPrompt }, ctx);
      if (result?.systemPrompt !== undefined) {
        systemPrompt = result.systemPrompt;
      }
      if (result?.message) {
        messages.push(result.message);
      }
    }
    return { systemPrompt, messages };
  }

  async emitContext(
    messages: RookMessage[],
    ctx: ExtensionContext,
  ): Promise<RookMessage[]> {
    let current = messages;
    for (const handler of this.getHandlers("context")) {
      const result = await handler({ type: "context", messages: current }, ctx);
      if (result?.messages) {
        current = result.messages;
      }
    }
    return current;
  }

  async emitToolCall(
    event: ToolCallEvent,
    ctx: ExtensionContext,
  ): Promise<ToolCallResult | undefined> {
    for (const handler of this.getHandlers("tool_call")) {
      const result = await handler(event, ctx);
      if (result?.block) return result;
    }
    return undefined;
  }

  async emitToolExecutionStart(
    event: ToolExecutionStartEvent,
    ctx: ExtensionContext,
  ): Promise<void> {
    for (const handler of this.getHandlers("tool_execution_start")) {
      await handler(event, ctx);
    }
  }

  async emitToolResult(
    event: ToolResultEvent,
    ctx: ExtensionContext,
  ): Promise<ToolResultEvent> {
    let current = event;
    for (const handler of this.getHandlers("tool_result")) {
      const override: ToolResultOverride | void = await handler(current, ctx);
      if (override) {
        current = {
          ...current,
          ...(override.content !== undefined
            ? { content: override.content }
            : {}),
          ...(override.details !== undefined
            ? { details: override.details }
            : {}),
          ...(override.isError !== undefined
            ? { isError: override.isError }
            : {}),
        };
      }
    }
    return current;
  }

  async emitToolExecutionEnd(
    event: ToolExecutionEndEvent,
    ctx: ExtensionContext,
  ): Promise<void> {
    for (const handler of this.getHandlers("tool_execution_end")) {
      await handler(event, ctx);
    }
  }

  async emitTurnEnd(event: TurnEndEvent, ctx: ExtensionContext): Promise<void> {
    for (const handler of this.getHandlers("turn_end")) {
      await handler(event, ctx);
    }
  }

  async emitAgentBeforeSettle(
    event: AgentBeforeSettleEvent,
    ctx: ExtensionContext,
  ): Promise<NonNullable<AgentBeforeSettleResult["entries"]>> {
    const entries: NonNullable<AgentBeforeSettleResult["entries"]> = [];
    for (const handler of this.getHandlers("agent_before_settle")) {
      const result = await handler(event, ctx);
      if (result?.entries?.length) {
        entries.push(...result.entries);
      }
    }
    return entries;
  }

  async emitAgentSettled(
    event: AgentSettledEvent,
    ctx: ExtensionContext,
  ): Promise<void> {
    for (const handler of this.getHandlers("agent_settled")) {
      await handler(event, ctx);
    }
  }
}

export type { ExtensionEventMap };
