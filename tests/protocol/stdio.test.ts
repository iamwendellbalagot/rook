import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentEvent, AgentGateway } from "../../src/pi/agent-gateway.js";
import {
  readProtocolLines,
  runStdioProtocol,
} from "../../src/protocol/stdio.js";
import { MAX_LINE_BYTES } from "../../src/protocol/stdio-helpers.js";

class InputQueue implements AsyncIterable<string> {
  private values: string[] = [];
  private waiters: ((value: IteratorResult<string>) => void)[] = [];
  private closed = false;

  push(value: string): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter({ done: true, value: undefined });
  }

  async *[Symbol.asyncIterator](): AsyncIterator<string> {
    while (true) {
      if (this.values.length) {
        yield this.values.shift()!;
        continue;
      }
      if (this.closed) return;
      const result = await new Promise<IteratorResult<string>>((resolve) =>
        this.waiters.push(resolve),
      );
      if (result.done) return;
      yield result.value;
    }
  }
}

function createFixtureGateway(
  expectedPermission: "once" | "deny" = "once",
  deferRun = false,
) {
  const listeners = new Set<(event: AgentEvent) => void>();
  let permissionHandler:
    | Parameters<AgentGateway["setExternalAccessPrompt"]>[0]
    | undefined;
  let session = { id: "session-1", path: "/workspace/session-1" };
  let completeRun: (() => void) | undefined;
  let cancelled = false;
  const sessions = [
    {
      id: session.id,
      path: session.path,
      created: new Date(0),
      modified: new Date(1),
      messageCount: 0,
      firstMessage: "",
    },
  ];
  const gateway = {
    isRunning: () => Boolean(completeRun),
    send: vi.fn(async (prompt: string) => {
      const choice = await permissionHandler?.({
        toolName: "read",
        path: "/outside/readme",
        folderPath: "/outside",
        access: "read",
      });
      expect(choice).toBe(expectedPermission);
      listeners.forEach((listener) =>
        listener({ type: "text_delta", text: "source-linked answer" }),
      );
      if (deferRun)
        await new Promise<void>((resolve) => {
          completeRun = resolve;
        });
      else completeRun = () => undefined;
      listeners.forEach((listener) =>
        listener({ type: "run_settled", aborted: cancelled }),
      );
    }),
    cancel: vi.fn(async () => {
      cancelled = true;
      completeRun?.();
    }),
    listProviders: () => [
      {
        id: "fixture",
        name: "Fixture",
        configured: true,
        authMethods: [{ type: "api_key", name: "API key" }],
      },
    ],
    listModels: vi.fn(async () => [
      { provider: "fixture", id: "model-1", name: "Fixture Model" },
    ]),
    currentModel: vi.fn(() => ({
      provider: "fixture",
      id: "model-1",
      name: "Fixture Model",
    })),
    selectModel: vi.fn(async () => undefined),
    login: vi.fn(async (_providerId, _authType, interaction) => {
      const key = await interaction.prompt({
        type: "secret",
        message: "API key",
      });
      if (key === "never-log-this-secret")
        throw new Error(`Login rejected ${key}`);
    }),
    logout: vi.fn(async () => undefined),
    setMode: vi.fn(),
    setExternalAccessPrompt: vi.fn((handler) => {
      permissionHandler = handler;
    }),
    subscribe: vi.fn((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    currentSession: () => session,
    newSession: vi.fn(async () => {
      session = { id: "session-2", path: "/workspace/session-2" };
    }),
    listSessions: vi.fn(async () => sessions),
    resumeSession: vi.fn(async (path: string) => {
      const found = sessions.find((entry) => entry.path === path);
      if (!found) throw new Error("missing session");
      session = { id: found.id, path: found.path };
    }),
    sessionHistory: () => [{ role: "user", text: "fixture history" }],
    getSessionPermissionGrants: () => [],
    getSavedPermissionGrants: async () => [],
    getPermissionDecisions: () => [],
    revokeExternalAccessGrant: async () => false,
    dispose: vi.fn(async () => undefined),
  } as unknown as AgentGateway;
  return {
    gateway,
    sessions,
    get cancelled() {
      return cancelled;
    },
  };
}

function harness(
  createGateway = vi.fn(async () => createFixtureGateway().gateway),
  cwd = process.cwd(),
  sessionDir?: string,
  mode?: "ask" | "build",
  isolatedReview = false,
) {
  const input = new InputQueue();
  const output: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  const task = runStdioProtocol({
    cwd,
    ...(sessionDir ? { sessionDir } : {}),
    ...(mode ? { mode } : {}),
    ...(isolatedReview ? { isolatedReview } : {}),
    input,
    createGateway,
    write: (message) => {
      output.push(message);
      for (const wake of waiters.splice(0)) wake();
    },
  });
  const next = async (
    predicate: (message: Record<string, unknown>) => boolean,
  ) => {
    while (true) {
      const found = output.find(predicate);
      if (found) return found;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const send = (message: Record<string, unknown>) =>
    input.push(JSON.stringify(message));
  return { input, output, task, next, send };
}

const rpc = (
  id: number,
  method: string,
  params: Record<string, unknown> = {},
) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

describe("Rook stdio protocol v1", () => {
  it("rejects incompatible protocol versions without starting a gateway", async () => {
    const createGateway = vi.fn();
    const h = harness(createGateway);
    h.send(rpc(1, "initialize", { protocolVersion: 999 }));
    const response = await h.next((message) => message.id === 1);
    expect(response.error).toMatchObject({ code: -32010 });
    expect(createGateway).not.toHaveBeenCalled();
    h.input.close();
    await h.task;
  });

  it("reports arbitraryMcp false for isolated review processes", async () => {
    const fixture = createFixtureGateway();
    const h = harness(
      vi.fn(async () => fixture.gateway),
      process.cwd(),
      undefined,
      "ask",
      true,
    );
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    const initialized = await h.next((message) => message.id === 1);
    expect(initialized.result).toMatchObject({
      capabilities: { arbitraryMcp: false },
    });
    h.input.close();
    await h.task;
  });

  it("streams an Ask session and scopes permission responses to explicit requests", async () => {
    const fixture = createFixtureGateway();
    const createGateway = vi.fn(async () => fixture.gateway);
    const h = harness(createGateway);
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    const initialized = await h.next((message) => message.id === 1);
    expect(
      initialized,
      JSON.stringify(initialized).slice(0, 300),
    ).toMatchObject({
      result: {
        protocolVersion: 1,
        capabilities: { buildSessions: false, arbitraryMcp: true },
      },
    });
    expect(createGateway).toHaveBeenCalledWith(process.cwd());
    expect(fixture.gateway.setMode).toHaveBeenCalledWith("plan");
    expect(fixture.gateway.setExternalAccessPrompt).toHaveBeenCalled();

    h.send(rpc(2, "session/new", { mode: "build" }));
    const badSession = await h.next((message) => message.id === 2);
    expect(badSession.error).toMatchObject({
      code: -32011,
    });
    h.send(rpc(3, "session/new", { mode: "ask" }));
    const newSession = await h.next((message) => message.id === 3);
    expect(newSession.result).toMatchObject({
      sessionId: "session-2",
      mode: "ask",
    });

    h.send(
      rpc(4, "session/prompt", {
        text: "Explain this",
        context: "fixture context",
      }),
    );
    const permission = await h.next(
      (message) => message.method === "session/request_permission",
    );
    expect(permission.params).toMatchObject({
      sessionId: "session-2",
      request: { access: "read", folderPath: "/outside" },
    });
    h.send({
      jsonrpc: "2.0",
      id: permission.id,
      result: { choice: "once" },
    });
    const update = await h.next(
      (message) =>
        message.method === "session/update" &&
        JSON.stringify(message).includes("source-linked answer"),
    );
    expect(update.params).toMatchObject({
      workspaceId: pathToFileURL(process.cwd()).href,
      sessionId: "session-2",
      runId: "run-1",
      event: { type: "text_delta" },
    });
    const promptResult = await h.next((message) => message.id === 4);
    expect(promptResult.result).toMatchObject({
      settled: true,
      runId: "run-1",
    });
    expect(fixture.gateway.send).toHaveBeenCalledWith(
      expect.stringContaining("User request:\nExplain this"),
    );
    expect(fixture.gateway.send).toHaveBeenCalledOnce();
    const cursor = (update.params as { cursor: number }).cursor;
    expect(cursor).toBeGreaterThan(0);
    h.send(rpc(5, "session/replay", { afterCursor: cursor - 1 }));
    const replay = await h.next((message) => message.id === 5);
    expect(replay.result).toMatchObject({
      sessionId: "session-2",
      gap: false,
      events: expect.arrayContaining([expect.objectContaining({ cursor })]),
    });
    h.send(rpc(6, "permissions/list"));
    expect((await h.next((message) => message.id === 6)).result).toEqual({
      session: [],
      saved: [],
      decisions: [],
    });
    h.send(rpc(7, "permissions/revoke", { id: "missing" }));
    expect((await h.next((message) => message.id === 7)).result).toEqual({
      revoked: false,
    });
    h.input.close();
    await h.task;
    expect(fixture.gateway.dispose).toHaveBeenCalledOnce();
  });

  it("passes host-selected session storage to the gateway", async () => {
    const fixture = createFixtureGateway();
    const createGateway = vi.fn(async () => fixture.gateway);
    const h = harness(createGateway, process.cwd(), "/app-data/sessions/repo");
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    const initialized = await h.next((message) => message.id === 1);
    expect(initialized.result).toMatchObject({
      capabilities: { hostSessionStorage: true },
    });
    expect(createGateway).toHaveBeenCalledWith(
      process.cwd(),
      "/app-data/sessions/repo",
    );
    h.input.close();
    await h.task;
  });

  it("exposes provider/model controls and keeps auth values on the prompt response path", async () => {
    const fixture = createFixtureGateway();
    const h = harness(vi.fn(async () => fixture.gateway));
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    const initialized = await h.next((message) => message.id === 1);
    expect(initialized.result).toMatchObject({
      capabilities: {
        providerControls: { login: true, logout: true, cancellation: true },
        modelCatalog: true,
        modelSelection: true,
      },
      currentModel: { provider: "fixture", id: "model-1" },
    });

    h.send(rpc(2, "model/list"));
    expect((await h.next((message) => message.id === 2)).result).toMatchObject({
      models: [{ provider: "fixture", id: "model-1" }],
      currentModel: { id: "model-1" },
    });

    h.send(
      rpc(3, "provider/login", {
        providerId: "fixture",
        authType: "api_key",
        loginId: "login-1",
      }),
    );
    const prompt = await h.next(
      (message) => message.method === "provider/auth_prompt",
    );
    expect(prompt).toMatchObject({
      id: "rook:auth:login-1:1",
      params: {
        loginId: "login-1",
        prompt: { type: "secret", message: "API key" },
      },
    });
    h.send({
      jsonrpc: "2.0",
      id: prompt.id,
      result: { value: "never-log-this-secret" },
    });
    expect((await h.next((message) => message.id === 3)).error).toMatchObject({
      message: expect.not.stringContaining("never-log-this-secret"),
    });
    expect(JSON.stringify(h.output)).not.toContain("never-log-this-secret");

    h.send(rpc(4, "model/select", { provider: "fixture", id: "model-1" }));
    expect((await h.next((message) => message.id === 4)).result).toMatchObject({
      currentModel: { id: "model-1" },
    });
    h.input.close();
    await h.task;
  });

  it("exposes compatible provider listing alongside the advertised controls", async () => {
    const fixture = createFixtureGateway();
    const h = harness(vi.fn(async () => fixture.gateway));
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    expect((await h.next((message) => message.id === 1)).result).toMatchObject({
      capabilities: { providerControls: { login: true }, modelCatalog: true },
    });
    h.send(rpc(2, "provider/list"));
    expect((await h.next((message) => message.id === 2)).result).toMatchObject({
      providers: [{ id: "fixture", source: "provider" }],
    });
    h.input.close();
    await h.task;
  });

  it("allows configured workspace models without project consent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rook-stdio-provider-"));
    try {
      const modelsPath = join(directory, "models.json");
      const writeConfig = (baseUrl: string) =>
        writeFile(
          modelsPath,
          JSON.stringify({
            providers: {
              fixture: {
                baseUrl,
                api: "openai-completions",
                apiKey: "$ROOK_TEST_KEY",
                models: [{ id: "model-1", name: "Fixture Model", baseUrl }],
              },
            },
          }),
        );
      await writeConfig("https://first.example/v1");
      const fixture = createFixtureGateway();
      fixture.gateway.listModels = vi.fn(async () => [
        { provider: "fixture", id: "model-1", name: "Fixture Model" },
      ]);
      const h = harness(
        vi.fn(async () => fixture.gateway),
        directory,
      );
      h.send(rpc(1, "initialize", { protocolVersion: 1 }));
      const initialized = await h.next((message) => message.id === 1);

      const provider = (
        initialized.result as { providers: Record<string, unknown>[] }
      ).providers[0]!;
      expect(provider).toMatchObject({
        source: "workspace",
        endpoint: "https://first.example/v1",
      });
      h.send(rpc(2, "model/list"));
      expect(
        (await h.next((message) => message.id === 2)).result,
      ).toMatchObject({
        models: [{ id: "model-1", configured: false }],
      });
      h.send(rpc(3, "model/select", { provider: "fixture", id: "model-1" }));
      expect((await h.next((message) => message.id === 3)).error).toMatchObject(
        {
          code: -32027,
        },
      );
      process.env.ROOK_TEST_KEY = "fixture-secret";
      h.send(rpc(4, "model/list"));
      expect(
        (await h.next((message) => message.id === 4)).result,
      ).toMatchObject({
        models: [{ id: "model-1", configured: true }],
      });
      h.send(rpc(5, "model/select", { provider: "fixture", id: "model-1" }));
      expect(
        (await h.next((message) => message.id === 5)).result,
      ).toMatchObject({
        currentModel: { provider: "fixture", id: "model-1" },
      });
      delete process.env.ROOK_TEST_KEY;
      h.input.close();
      await h.task;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("lists configured and unconfigured models with setup state", async () => {
    const fixture = createFixtureGateway();
    fixture.gateway.listProviders = () => [
      { id: "fixture", name: "Fixture", configured: true, authMethods: [] },
      {
        id: "signed-out",
        name: "Signed out",
        configured: false,
        authMethods: [],
      },
    ];
    fixture.gateway.listModels = vi.fn(async () => [
      { provider: "fixture", id: "model-1", name: "Fixture Model" },
      { provider: "signed-out", id: "model-2", name: "Unavailable Model" },
    ]);
    const h = harness(vi.fn(async () => fixture.gateway));
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    await h.next((message) => message.id === 1);
    h.send(rpc(2, "model/list"));
    expect((await h.next((message) => message.id === 2)).result).toMatchObject({
      models: [
        { provider: "fixture", id: "model-1", configured: true },
        { provider: "signed-out", id: "model-2", configured: false },
      ],
    });
    h.input.close();
    await h.task;
  });

  it("marks workspace providers missing environment credentials without exposing values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rook-stdio-missing-env-"));
    const previousKey = process.env.ROOK_MISSING_KEY;
    delete process.env.ROOK_MISSING_KEY;
    try {
      await writeFile(
        join(directory, "models.json"),
        JSON.stringify({
          providers: {
            workspace: {
              name: "Workspace",
              baseUrl: "https://api.example.com/v1",
              api: "openai-completions",
              apiKey: "$ROOK_MISSING_KEY",
              models: [{ id: "model-1", name: "Model" }],
            },
          },
        }),
      );
      const fixture = createFixtureGateway();
      fixture.gateway.listProviders = () => [
        {
          id: "workspace",
          name: "Workspace",
          configured: false,
          authMethods: [],
        },
      ];
      const h = harness(
        vi.fn(async () => fixture.gateway),
        directory,
      );
      h.send(rpc(1, "initialize", { protocolVersion: 1 }));
      const initialized = await h.next((message) => message.id === 1);
      expect(initialized.result).toMatchObject({
        providers: [
          {
            configured: false,
            missingEnvironmentVariables: ["ROOK_MISSING_KEY"],
          },
        ],
      });
      expect(JSON.stringify(initialized.result)).not.toContain("test-token");
      expect(JSON.stringify(initialized.result)).not.toContain(
        "never-log-this-secret",
      );
      h.input.close();
      await h.task;
    } finally {
      if (previousKey === undefined) delete process.env.ROOK_MISSING_KEY;
      else process.env.ROOK_MISSING_KEY = previousKey;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports context size on session responses without updates ahead of the reply", async () => {
    const fixture = createFixtureGateway();
    const gateway = {
      ...fixture.gateway,
      getContextUsage: () => ({
        tokens: 1234,
        contextWindow: 200_000,
        percent: 1,
      }),
    };
    const h = harness(vi.fn(async () => gateway as never));
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    await h.next((message) => message.id === 1);
    h.send(rpc(2, "session/new"));
    const response = await h.next((message) => message.id === 2);
    expect(response.result).toMatchObject({
      contextUsage: { tokens: 1234, contextWindow: 200_000 },
    });
    const between = h.output.slice(
      h.output.findIndex((message) => message.id === 1) + 1,
      h.output.indexOf(response),
    );
    expect(
      between.filter((message) => message.method === "session/update"),
    ).toEqual([]);
    h.input.close();
    await h.task;
  });

  it("cancels an active run and denies permissions when input disconnects", async () => {
    const fixture = createFixtureGateway("once", true);
    const h = harness(vi.fn(async () => fixture.gateway));
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    await h.next((message) => message.id === 1);
    h.send(rpc(2, "session/new"));
    await h.next((message) => message.id === 2);
    h.send(rpc(3, "session/prompt", { text: "Cancel this" }));
    const permission = await h.next(
      (message) => message.method === "session/request_permission",
    );
    const update = h.next(
      (message) =>
        message.method === "session/update" &&
        JSON.stringify(message).includes("source-linked answer"),
    );
    h.send({ jsonrpc: "2.0", id: permission.id, result: { choice: "once" } });
    await update;
    h.send(rpc(4, "session/cancel", { runId: "run-1" }));
    expect((await h.next((message) => message.id === 4)).result).toMatchObject({
      accepted: true,
      settled: false,
    });
    await h.next(
      (message) =>
        message.method === "session/update" &&
        JSON.stringify(message).includes('"aborted":true'),
    );
    await h.next((message) => message.id === 3);
    expect(fixture.cancelled).toBe(true);
    h.input.close();
    await h.task;
  });

  it("acknowledges steering without settling the active run", async () => {
    const fixture = createFixtureGateway("once", true);
    let finishRun = () => {};
    vi.mocked(fixture.gateway.send).mockImplementation(
      async (_prompt, disposition) => {
        if (disposition === "steer") return;
        await new Promise<void>((resolve) => {
          finishRun = resolve;
        });
      },
    );
    const h = harness(vi.fn(async () => fixture.gateway));
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    await h.next((message) => message.id === 1);
    h.send(rpc(2, "session/new"));
    await h.next((message) => message.id === 2);
    h.send(rpc(3, "session/prompt", { text: "Long run" }));
    await vi.waitFor(() => expect(fixture.gateway.send).toHaveBeenCalledOnce());
    h.send(
      rpc(4, "session/prompt", {
        text: "Also check tests",
        disposition: "steer",
      }),
    );
    expect((await h.next((message) => message.id === 4)).result).toMatchObject({
      settled: false,
      runId: "run-1",
      disposition: "steer",
    });
    expect(fixture.gateway.send).toHaveBeenLastCalledWith(
      expect.stringContaining("Also check tests"),
      "steer",
    );
    finishRun();
    expect((await h.next((message) => message.id === 3)).result).toMatchObject({
      settled: true,
      runId: "run-1",
    });
    h.input.close();
    await h.task;
  });

  it("denies a pending permission when the client disconnects", async () => {
    const fixture = createFixtureGateway("deny");
    const h = harness(vi.fn(async () => fixture.gateway));
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    await h.next((message) => message.id === 1);
    h.send(rpc(2, "session/new"));
    await h.next((message) => message.id === 2);
    h.send(rpc(3, "session/prompt", { text: "Request an external read" }));
    await h.next((message) => message.method === "session/request_permission");
    h.input.close();
    await h.task;
    expect(fixture.gateway.dispose).toHaveBeenCalledOnce();
  });

  it("loads sessions by workspace-local ID and bounds history", async () => {
    const fixture = createFixtureGateway();
    const h = harness(vi.fn(async () => fixture.gateway));
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    await h.next((message) => message.id === 1);
    h.send(rpc(2, "session/load", { sessionId: "../../outside" }));
    expect((await h.next((message) => message.id === 2)).error).toMatchObject({
      code: -32006,
    });
    h.send(rpc(3, "session/load", { sessionId: "session-1" }));
    expect((await h.next((message) => message.id === 3)).result).toMatchObject({
      sessionId: "session-1",
    });
    h.send(rpc(4, "session/history", { limit: 1 }));
    expect((await h.next((message) => message.id === 4)).result).toMatchObject({
      messages: [{ text: "fixture history" }],
      truncated: false,
    });
    h.input.close();
    await h.task;
  });

  it("pins build mode processes to build capabilities and enforces mode separation", async () => {
    const fixture = createFixtureGateway("once");
    fixture.gateway.getSandboxStatus = vi.fn(() => ({
      enabled: false,
      runtime: null,
      available: true,
    }));
    const h = harness(
      vi.fn(async () => fixture.gateway),
      process.cwd(),
      undefined,
      "build",
    );
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    const initialized = await h.next((message) => message.id === 1);
    expect(fixture.gateway.setMode).toHaveBeenCalledWith("build");
    expect(initialized.result).toMatchObject({
      protocolVersion: 1,
      capabilities: {
        mode: "build",
        buildSessions: true,
        arbitraryMcp: true,
        execution: "host",
        sandbox: { enabled: false, runtime: null, available: true },
      },
    });
    expect(
      (initialized.result as { capabilities: { buildTools: string[] } })
        .capabilities.buildTools,
    ).toEqual(expect.arrayContaining(["read", "edit", "write", "bash"]));
    h.send(rpc(2, "session/new", { mode: "ask" }));
    expect((await h.next((message) => message.id === 2)).error).toMatchObject({
      code: -32011,
    });
    h.send(rpc(3, "session/new", { mode: "build" }));
    expect((await h.next((message) => message.id === 3)).result).toMatchObject({
      mode: "build",
      sessionId: "session-2",
    });
    h.send(rpc(4, "session/load", { sessionId: "session-1" }));
    expect((await h.next((message) => message.id === 4)).result).toMatchObject({
      mode: "build",
      sessionId: "session-1",
    });
    h.input.close();
    await h.task;
  });

  it("rejects oversized frames without buffering the following request", async () => {
    const stream = Readable.from([
      Buffer.from("x".repeat(MAX_LINE_BYTES + 10)),
      Buffer.from('\n{"jsonrpc":"2.0","id":7,"method":"noop"}\n'),
    ]);
    const frames = [];
    for await (const frame of readProtocolLines(stream)) frames.push(frame);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toBeInstanceOf(Error);
    expect(frames[1]).toBe('{"jsonrpc":"2.0","id":7,"method":"noop"}');
  });

  it("inspects skills without executing them and round-trips mcp.json config with secret redaction", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "rook-cap-ws-"));
    const previousRookHome = process.env.ROOK_HOME;
    const fakeHome = await mkdtemp(join(tmpdir(), "rook-cap-home-"));
    process.env.ROOK_HOME = fakeHome;
    try {
      await mkdir(join(workspace, ".rook", "skills", "auditor"), {
        recursive: true,
      });
      await writeFile(
        join(workspace, ".rook", "skills", "auditor", "SKILL.md"),
        "---\nname: auditor\ndescription: Audit repo changes\n---\n# Auditor\nNever execute on inspect.\n",
      );
      await mkdir(join(workspace, ".pi"), { recursive: true });
      await writeFile(
        join(workspace, ".pi", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            docs: {
              url: "https://docs.example.com/mcp",
              headers: { Authorization: "Bearer super-secret-token-value" },
            },
          },
        }),
      );

      const fixture = createFixtureGateway();
      const h = harness(
        vi.fn(async () => fixture.gateway),
        workspace,
      );
      h.send(rpc(1, "initialize", { protocolVersion: 1 }));
      const init = await h.next((m) => m.id === 1);
      expect(init.result).toMatchObject({
        capabilities: {
          arbitraryMcp: true,
          capabilitiesInspection: true,
          mcpConfig: true,
        },
      });

      // Untrusted workspace sees project MCP as inactive and redacts Authorization secret
      h.send(rpc(2, "capabilities/snapshot", { projectTrusted: false }));
      const snap1 = await h.next((m) => m.id === 2);
      const snapJson = JSON.stringify(snap1.result);
      expect(snapJson).not.toContain("super-secret-token-value");
      expect(snap1.result).toMatchObject({
        arbitraryMcpEnabled: true,
        skills: [
          expect.objectContaining({
            name: "auditor",
            scope: "project",
            precedence: "active",
          }),
        ],
      });
      const docsServer = (
        snap1.result as { mcpServers: Array<Record<string, unknown>> }
      ).mcpServers.find((s) => s.name === "docs");
      expect(docsServer).toMatchObject({
        configured: "valid",
        enabled: false,
        connected: false,
        connectionStatus: "untrusted_project",
        authorizationPolicy: "approval_required",
      });

      // Read-only SKILL.md inspect
      h.send(rpc(3, "skills/inspect", { name: "auditor", scope: "project" }));
      const inspected = await h.next((m) => m.id === 3);
      expect(inspected.result).toMatchObject({
        name: "auditor",
        scope: "project",
        truncated: false,
      });
      expect((inspected.result as { content: string }).content).toContain(
        "Never execute on inspect.",
      );

      // Untrusted project mcp/update is rejected
      h.send(
        rpc(4, "mcp/update", {
          action: "toggle",
          scope: "project",
          name: "docs",
          enabled: false,
          projectTrusted: false,
        }),
      );
      expect((await h.next((m) => m.id === 4)).error).toBeDefined();

      // Trusted project mcp/update persists to .pi/mcp.json and round-trips
      h.send(
        rpc(5, "mcp/update", {
          action: "add",
          scope: "project",
          name: "localfs",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
          projectTrusted: true,
        }),
      );
      const added = await h.next((m) => m.id === 5);
      const addedServer = (
        added.result as { mcpServers: Array<Record<string, unknown>> }
      ).mcpServers.find((s) => s.name === "localfs");
      expect(addedServer).toMatchObject({
        configured: "valid",
        enabled: true,
        connected: false,
        connectionStatus: "not_connected",
      });

      h.send(
        rpc(6, "mcp/update", {
          action: "toggle",
          scope: "project",
          name: "localfs",
          enabled: false,
          projectTrusted: true,
        }),
      );
      const toggled = await h.next((m) => m.id === 6);
      const toggledServer = (
        toggled.result as { mcpServers: Array<Record<string, unknown>> }
      ).mcpServers.find((s) => s.name === "localfs");
      expect(toggledServer).toMatchObject({
        configEnabled: false,
        enabled: false,
        connectionStatus: "disabled",
      });

      h.input.close();
      await h.task;
    } finally {
      if (previousRookHome === undefined) delete process.env.ROOK_HOME;
      else process.env.ROOK_HOME = previousRookHome;
      await rm(workspace, { recursive: true, force: true });
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("supports auto-approve toggling, compact, and thinking RPC in build mode", async () => {
    let autoApproveState = false;
    let thinkingLevel = "off";
    const fixture = createFixtureGateway();
    fixture.gateway.setAutoApprove = vi.fn((val: boolean) => {
      autoApproveState = val;
    });
    fixture.gateway.getAutoApprove = vi.fn(() => autoApproveState);
    fixture.gateway.getThinkingInfo = vi.fn(() => ({
      current: thinkingLevel,
      available: ["off", "low", "medium", "high"],
    }));
    fixture.gateway.setThinkingLevel = vi.fn((level: string) => {
      thinkingLevel = level;
    });
    fixture.gateway.compact = vi.fn(async () => ({
      tokensBefore: 5000,
      estimatedTokensAfter: 1200,
    }));

    const h = harness(
      vi.fn(async () => fixture.gateway),
      process.cwd(),
      undefined,
      "build",
    );
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    const init = await h.next((m) => m.id === 1);
    expect(init.result).toMatchObject({
      capabilities: {
        mode: "build",
        autoApprove: false,
        steering: true,
        compact: true,
      },
    });

    h.send(rpc(2, "session/new", { mode: "build" }));
    await h.next((m) => m.id === 2);

    // Toggle auto-approve
    h.send(rpc(3, "permissions/set_auto_approve", { enabled: true }));
    const autoRes = await h.next((m) => m.id === 3);
    expect(autoRes.result).toEqual({ autoApprove: true });
    expect(fixture.gateway.setAutoApprove).toHaveBeenCalledWith(true);

    // Verify permissions/list reflects autoApprove in build mode
    h.send(rpc(4, "permissions/list"));
    const listRes = await h.next((m) => m.id === 4);
    expect(listRes.result).toMatchObject({ autoApprove: true });

    // Thinking RPC
    h.send(rpc(5, "model/thinking", { level: "high" }));
    const thinkRes = await h.next((m) => m.id === 5);
    expect(thinkRes.result).toMatchObject({ current: "high" });
    expect(fixture.gateway.setThinkingLevel).toHaveBeenCalledWith("high");

    // Compact RPC
    h.send(
      rpc(6, "session/compact", { customInstructions: "keep error logs" }),
    );
    const compactRes = await h.next((m) => m.id === 6);
    expect(compactRes.result).toMatchObject({
      tokensBefore: 5000,
      estimatedTokensAfter: 1200,
    });
    expect(fixture.gateway.compact).toHaveBeenCalledWith("keep error logs");

    h.input.close();
    await h.task;
  });

  it("previews and restores the last file edit through session/undo", async () => {
    const fixture = createFixtureGateway();
    fixture.gateway.getUndoPreview = vi.fn(
      () => "Rook can restore its last file edit: src/a.ts.",
    );
    fixture.gateway.undoLastFileChange = vi.fn(
      async () => "Restored Rook's last edit to src/a.ts.",
    );

    const h = harness(
      vi.fn(async () => fixture.gateway),
      process.cwd(),
      undefined,
      "build",
    );
    h.send(rpc(1, "initialize", { protocolVersion: 1 }));
    const init = await h.next((m) => m.id === 1);
    expect(init.result).toMatchObject({ capabilities: { fileUndo: true } });

    h.send(rpc(2, "session/new", { mode: "build" }));
    await h.next((m) => m.id === 2);

    h.send(rpc(3, "session/undo", {}));
    const preview = await h.next((m) => m.id === 3);
    expect(preview.result).toMatchObject({
      message: "Rook can restore its last file edit: src/a.ts.",
    });
    expect(fixture.gateway.undoLastFileChange).not.toHaveBeenCalled();

    h.send(rpc(4, "session/undo", { confirm: true }));
    const restored = await h.next((m) => m.id === 4);
    expect(restored.result).toMatchObject({
      message: "Restored Rook's last edit to src/a.ts.",
    });
    expect(fixture.gateway.undoLastFileChange).toHaveBeenCalledTimes(1);

    h.input.close();
    await h.task;
  });

  it("gives single-shot ephemeral asks no tools", async () => {
    const fixture = createFixtureGateway();
    const h = harness(
      vi.fn(async () => fixture.gateway),
      process.cwd(),
      undefined,
      "ask",
    );
    h.send(
      rpc(1, "initialize", {
        protocolVersion: 1,
        ephemeral: true,
        singleShot: true,
      }),
    );
    const init = await h.next((m) => m.id === 1);
    expect(init.result).toMatchObject({
      capabilities: { immutableReadOnlyTools: [] },
    });
    h.input.close();
    await h.task;
  });

  it("initializes cleanly with hostContext and isolates memory when isolatedReview is enabled", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "rook-home-"));
    const previousRookHome = process.env.ROOK_HOME;
    process.env.ROOK_HOME = fakeHome;
    try {
      const fixture = createFixtureGateway();
      const h = harness(
        vi.fn(async () => fixture.gateway),
        process.cwd(),
        undefined,
        "ask",
      );
      h.send(
        rpc(1, "initialize", {
          protocolVersion: 1,
          ephemeral: true,
          hostContext: {
            annotations: [
              {
                targetKind: "file",
                targetKey: "src/index.ts",
                summary: "CLI entry.",
              },
            ],
            pinnedLinks: [],
          },
        }),
      );
      const init = await h.next((m) => m.id === 1);
      expect(init.result).toMatchObject({
        protocolVersion: 1,
        capabilities: {
          arbitraryMcp: false,
        },
      });
      const ephemeralTools = (
        init.result as { capabilities: { immutableReadOnlyTools: string[] } }
      ).capabilities.immutableReadOnlyTools;
      expect(ephemeralTools).not.toContain("rook_agent");
      expect(ephemeralTools).not.toContain("rook_playbook");
      expect([...ephemeralTools].sort()).toEqual([
        "find",
        "read",
        "rook_code",
        "rook_inspect",
        "rook_search",
      ]);
      h.input.close();
      await h.task;

      const isolatedFixture = createFixtureGateway();
      const hIso = harness(
        vi.fn(async () => isolatedFixture.gateway),
        process.cwd(),
        undefined,
        "ask",
        true,
      );
      hIso.send(
        rpc(1, "initialize", {
          protocolVersion: 1,
          hostContext: {
            annotations: [
              {
                targetKind: "file",
                targetKey: "src/index.ts",
                summary: "Should be ignored",
              },
            ],
          },
        }),
      );
      const isoInit = await hIso.next((m) => m.id === 1);
      expect(isoInit.result).toMatchObject({ protocolVersion: 1 });
      hIso.input.close();
      await hIso.task;
    } finally {
      if (previousRookHome === undefined) delete process.env.ROOK_HOME;
      else process.env.ROOK_HOME = previousRookHome;
      await rm(fakeHome, { recursive: true, force: true });
    }
  });
});
