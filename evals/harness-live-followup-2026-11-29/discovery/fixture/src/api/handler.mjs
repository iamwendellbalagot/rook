import { sendWithRetry } from "../client/request.mjs";

export async function dispatchRequest(input, transport) {
  const request = { method: input.method ?? "GET", path: input.path };
  return sendWithRetry(request, transport);
}
