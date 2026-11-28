import { shouldRetry, waitBeforeRetry } from "../policy/retry.mjs";

export async function sendWithRetry(request, transport) {
  let attempts = 0;
  while (true) {
    attempts++;
    try {
      return await transport(request);
    } catch (error) {
      if (!shouldRetry(request, error, attempts)) throw error;
      await waitBeforeRetry(attempts);
    }
  }
}
