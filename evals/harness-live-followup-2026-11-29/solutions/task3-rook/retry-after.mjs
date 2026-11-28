export function parseRetryAfter(header, nowMs) {
  if (typeof header !== "string") return null;
  const value = header.trim();
  if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - nowMs) : null;
}
