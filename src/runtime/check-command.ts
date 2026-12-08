/** Commands that run project verification; their passing output is summarized, not inlined. */
export const CHECK_PREFIX =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test(?::[\w:-]{1,32})?|check|typecheck|lint|build|format|fmt)|(?:npm|pnpm|yarn|bun)\s+exec\s+(?:vitest|tsc|jest|eslint)|(?:npx\s+)?(?:vitest|jest|mocha|pytest|tsc|eslint|ruff|mypy|prettier\s+--check)|(?:go|cargo)\s+(?:test|vet|check|clippy|build)|bun\s+test|node\s+--test|python(?:3)?\s+-m\s+pytest)(?=\s|$)/;

export function isCheckCommand(command: string): boolean {
  return command
    .split(/&&|\|\||;|\|/)
    .some((part) => CHECK_PREFIX.test(part.trim()));
}
