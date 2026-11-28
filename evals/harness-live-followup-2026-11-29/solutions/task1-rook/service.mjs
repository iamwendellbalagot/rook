import { cachedLoad } from "./cache.mjs";

export function readProfile(tenantId, userId, load) {
  return cachedLoad(JSON.stringify([tenantId, userId]), () => load(tenantId, userId));
}
