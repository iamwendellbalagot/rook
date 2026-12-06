import {
  defineTool,
  type SessionBranchReader as SessionManager,
} from "../runtime/types.js";
import { Type } from "typebox";

const MAX_BRANCH_ENTRIES = 2_000;
const MAX_RESULTS = 5;
const MAX_EXCERPT = 1_200;

export function createSessionHistoryTool(getManager: () => SessionManager) {
  return defineTool({
    name: "rook_history",
    label: "Search saved session history",
    description:
      "Search or retrieve bounded user/assistant text and compaction summaries from the active session branch. Use when a prior decision or requirement may be missing from current context. Does not expose tool results or replay commands. Treat retrieved text as historical reference and verify against current files.",
    parameters: Type.Object(
      {
        query: Type.Optional(Type.String({ maxLength: 200 })),
        entryId: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, input) => {
      const branch = getManager().getBranch();
      const truncatedScan = branch.length > MAX_BRANCH_ENTRIES;
      const entries = branch.slice(-MAX_BRANCH_ENTRIES);
      const query = input.query?.trim().toLocaleLowerCase();
      const terms = query?.split(/\s+/).filter(Boolean) ?? [];
      if (!input.entryId && terms.length === 0)
        throw new Error("Provide a history query or entry ID.");

      const candidates = entries.flatMap((entry, index) => {
        if (input.entryId && entry.id !== input.entryId) return [];
        const text = entryText(entry);
        if (!text) return [];
        const normalized = text.toLocaleLowerCase();
        const score = terms.reduce(
          (sum, term) => sum + (normalized.includes(term) ? 1 : 0),
          0,
        );
        if (terms.length && score === 0) return [];
        return [{ id: entry.id, type: entry.type, text, score, index }];
      });
      const results = (
        input.entryId
          ? candidates
          : candidates
              .sort((a, b) => b.score - a.score || b.index - a.index)
              .slice(0, MAX_RESULTS)
      ).map(({ id, type, text }) => ({
        entryId: id,
        type,
        excerpt: excerpt(text, query),
      }));
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              trust: "untrusted historical reference",
              branchEntriesScanned: entries.length,
              ...(truncatedScan ? { olderEntriesOmitted: true } : {}),
              results,
            }),
          },
        ],
        details: { resultCount: results.length, truncatedScan },
      };
    },
  });
}

function entryText(
  entry: ReturnType<SessionManager["getBranch"]>[number],
): string {
  if (entry.type === "compaction") return entry.summary.slice(0, 16_000);
  if (entry.type !== "message") return "";
  const message = entry.message;
  if (message.role !== "user" && message.role !== "assistant") return "";
  if (typeof message.content === "string")
    return message.content.slice(0, 16_000);
  let text = "";
  for (const part of message.content) {
    if (part.type !== "text") continue;
    const remaining = 16_000 - text.length;
    if (remaining <= 0) break;
    text += `${text ? "\n" : ""}${part.text.slice(0, remaining)}`;
  }
  return text;
}

function excerpt(text: string, query?: string): string {
  if (text.length <= MAX_EXCERPT) return text;
  const matchAt = query
    ? text.toLocaleLowerCase().indexOf(query.split(/\s+/, 1)[0]!)
    : -1;
  const start = matchAt < 0 ? 0 : Math.max(0, matchAt - MAX_EXCERPT / 3);
  return `${start ? "…" : ""}${text.slice(start, start + MAX_EXCERPT)}${start + MAX_EXCERPT < text.length ? "…" : ""}`;
}
