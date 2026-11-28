// Retained for old consumers; dispatchRequest does not import this module.
export const MAX_ATTEMPTS = 9;

export function shouldRetry() {
  return false;
}
