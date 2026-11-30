import { describe, expect, it } from "vitest";
import { parseMcpStatus } from "../../src/pi/mcp-status.js";

describe("parseMcpStatus", () => {
  it("parses Pi's plain /mcp status text", () => {
    const report = parseMcpStatus(
      [
        "atlassian: needs sign-in, run /mcp login atlassian (direct)",
        "github: connected, 12 tools (hidden)",
        "fetch: disconnected, reconnects on next call (hidden)",
        "broken: failed (direct)",
        "    spawn uvx ENOENT",
        "    second line",
        "off: disabled (direct)",
        "config error: bad.json: invalid entry",
        'overridden: "x" registered by ext is overridden by "x" in global',
      ].join("\n"),
    );
    expect(report.servers).toEqual([
      {
        name: "atlassian",
        state: "needs-auth",
        toolCount: null,
        exposure: "direct",
        error: null,
      },
      {
        name: "github",
        state: "connected",
        toolCount: 12,
        exposure: "hidden",
        error: null,
      },
      {
        name: "fetch",
        state: "disconnected",
        toolCount: null,
        exposure: "hidden",
        error: null,
      },
      {
        name: "broken",
        state: "failed",
        toolCount: null,
        exposure: "direct",
        error: "spawn uvx ENOENT\nsecond line",
      },
      {
        name: "off",
        state: "disabled",
        toolCount: null,
        exposure: "direct",
        error: null,
      },
    ]);
    expect(report.issues).toEqual([
      "config error: bad.json: invalid entry",
      'overridden: "x" registered by ext is overridden by "x" in global',
    ]);
  });

  it("returns no servers for the empty status message", () => {
    expect(
      parseMcpStatus(
        "No MCP servers configured. Add them to /home/x/.pi/agent/mcp.json or .pi/mcp.json.",
      ).servers,
    ).toEqual([]);
  });
});
