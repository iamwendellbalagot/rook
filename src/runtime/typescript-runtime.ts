import type TypeScriptNamespace from "typescript-legacy";

/** The TypeScript compiler API. Type-only here; the runtime module loads lazily. */
export type TypeScript = typeof TypeScriptNamespace;

let loading: Promise<TypeScript> | undefined;

/**
 * The TypeScript compiler is ~10 MB of parsing and checking code. Loading it at
 * import time taxed every Rook process (read-only Ask, reviews, CLI) even when no
 * TypeScript analysis ran, so it is imported on first use and then reused.
 */
export function loadTypeScript(): Promise<TypeScript> {
  loading ??= import("typescript-legacy").then((module) => module.default);
  return loading;
}
