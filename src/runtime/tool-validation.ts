import { Value } from "typebox/value";
import type { RookToolDefinition } from "./types.js";

const MAX_VALIDATION_ERRORS = 3;

export type ToolArgumentValidation =
  | { ok: true }
  | { ok: false; message: string };

/**
 * Validates LLM-supplied tool call arguments against the tool's TypeBox schema
 * before invoking `tool.execute`, returning an actionable error for the model.
 */
export function validateToolArguments(
  tool: Pick<RookToolDefinition, "name" | "parameters">,
  args: Record<string, unknown>,
): ToolArgumentValidation {
  if (!tool.parameters || typeof tool.parameters !== "object") {
    return { ok: true };
  }

  try {
    if (Value.Check(tool.parameters, args)) {
      return { ok: true };
    }
    const errors: string[] = [];
    for (const err of Value.Errors(tool.parameters, args)) {
      const path = err.instancePath || err.schemaPath || "/";
      errors.push(`${path}: ${err.message}`);
      if (errors.length >= MAX_VALIDATION_ERRORS) break;
    }
    const detail = errors.length
      ? errors.join("; ")
      : "Arguments failed schema validation.";
    return {
      ok: false,
      message: `Invalid arguments for '${tool.name}': ${detail}`,
    };
  } catch {
    // External/non-TypeBox JSON schemas (e.g. MCP tools) skip local validation.
    return { ok: true };
  }
}
