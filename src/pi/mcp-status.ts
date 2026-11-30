export interface McpServerStatus {
  name: string;
  /** "connected", "needs-auth", "disabled", "disconnected", or another Pi connection state. */
  state: string;
  toolCount: number | null;
  exposure: string;
  error: string | null;
}

export interface McpStatusReport {
  servers: McpServerStatus[];
  /** Configuration errors and overridden registrations that Pi reports. */
  issues: string[];
}

const NEEDS_SIGN_IN = /^(.+?): needs sign-in, run \/mcp login .+ \((\w+)\)$/;
const SERVER = /^(.+?): (.+) \((\w+)\)$/;

/** Parses the plain-text status Pi prints for `/mcp` outside the TUI. */
export function parseMcpStatus(text: string): McpStatusReport {
  const servers: McpServerStatus[] = [];
  const issues: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("    ")) {
      const current = servers.at(-1);
      if (current) {
        const detail = line.trim();
        current.error = current.error ? `${current.error}\n${detail}` : detail;
      }
      continue;
    }
    if (line.startsWith("config error: ") || line.startsWith("overridden: ")) {
      issues.push(line);
      continue;
    }
    const signIn = NEEDS_SIGN_IN.exec(line);
    if (signIn) {
      servers.push({
        name: signIn[1]!,
        state: "needs-auth",
        toolCount: null,
        exposure: signIn[2]!,
        error: null,
      });
      continue;
    }
    const server = SERVER.exec(line);
    if (!server) continue;
    const body = server[2]!;
    const tools = /(?:^|, )(\d+) tools/.exec(body);
    servers.push({
      name: server[1]!,
      state: body.split(",")[0]!.trim(),
      toolCount: tools ? Number(tools[1]) : null,
      exposure: server[3]!,
      error: null,
    });
  }
  return { servers, issues };
}
