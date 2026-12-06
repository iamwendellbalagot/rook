import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Config directory compatibility helpers.
 *
 * Preserves `~/.pi/agent` and `<workspace>/.pi` defaults so Laplace's direct
 * reads/writes (`custom_providers.rs`, `capabilities.rs`) and existing user
 * credentials continue to work seamlessly without a breaking migration.
 */
export const CONFIG_DIR_NAME = ".pi";

export function getAgentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (override) return resolve(override);
  return join(homedir(), CONFIG_DIR_NAME, "agent");
}

export function getDefaultSessionsDir(): string {
  return join(getAgentDir(), "sessions");
}
