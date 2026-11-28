import { MAX_ATTEMPTS, RETRYABLE_CODES } from "./defaults.mjs";

export function shouldRetry(request, error, attempts) {
  return request.method === "GET" &&
    attempts < MAX_ATTEMPTS &&
    RETRYABLE_CODES.has(error.code);
}

export async function waitBeforeRetry(attempts) {
  await new Promise((resolve) => setTimeout(resolve, attempts * 10));
}
