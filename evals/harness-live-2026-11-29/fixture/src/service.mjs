import { cachedLoad } from "./cache.mjs";

export function readProfile(tenantId, userId, load) {
  return cachedLoad(`${tenantId}:${userId}`, () => load(tenantId, userId));
}
