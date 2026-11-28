export function parseRetryAfter(header, nowMs) {
  if (typeof header !== "string") return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const dateMs = Date.parse(header);
  return Number.isFinite(dateMs) ? dateMs - nowMs : null;
}
