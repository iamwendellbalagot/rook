import type {
  AgentEvent,
  AgentGateway,
  AgentResource,
  ExternalAccessGrant,
  SessionPermissionGrant,
  ModelInfo,
  PermissionDecision,
  PermissionMode,
  ProviderAuthInteraction,
  ProviderAuthType,
  SessionInfo,
  SessionCompactionResult,
  SessionMessage,
  ThinkingInfo,
} from "./agent-gateway.js";
import type { SubagentProfile } from "./subagents.js";
import type { SessionPredictionStats } from "./plyth-contracts.js";

export class MockAgentGateway implements AgentGateway {
  private running = false;
  isRunning(): boolean {
    return this.running;
  }
  private readonly handlers = new Set<(event: AgentEvent) => void>();

  getPlythMode(): "observe" {
    return "observe";
  }
  async setPlythIntegratedMode(mode: "off" | "integrated"): Promise<string> {
    return `PLYTH ${mode} mode is unavailable in the mock gateway.`;
  }
  controlPlythTrace(): string {
    return "PLYTH traces unavailable in the mock gateway.";
  }

  async send(prompt: string): Promise<void> {
    this.running = true;
    try {
      const response = `Mock response to: ${prompt}`;
      for (let offset = 0; offset < response.length; offset += 8) {
        const text = response.slice(offset, offset + 8);
        for (const handler of this.handlers)
          handler({ type: "text_delta", text });
      }
      for (const handler of this.handlers)
        handler({ type: "message_complete", text: response });
    } finally {
      this.running = false;
    }
    for (const handler of this.handlers)
      handler({ type: "run_settled", aborted: false });
  }

  async cancel(): Promise<void> {}

  async listModels(): Promise<ModelInfo[]> {
    return [];
  }

  currentModel(): undefined {
    return undefined;
  }

  async selectModel(): Promise<void> {
    throw new Error("The mock gateway has no model catalog.");
  }

  listProviders(): [] {
    return [];
  }

  async login(
    _providerId: string,
    _authType: ProviderAuthType,
    _interaction: ProviderAuthInteraction,
  ): Promise<void> {
    throw new Error("The mock gateway has no provider credentials.");
  }

  async logout(): Promise<void> {
    throw new Error("The mock gateway has no provider credentials.");
  }

  getThinkingInfo(): ThinkingInfo {
    return { current: "medium", available: ["medium"] };
  }

  setThinkingLevel(): void {}

  async listSessions(): Promise<SessionInfo[]> {
    return [];
  }

  currentSession() {
    return { id: "mock" };
  }

  sessionHistory(): SessionMessage[] {
    return [];
  }

  listSkills(): AgentResource[] {
    return [];
  }

  listPromptTemplates(): AgentResource[] {
    return [];
  }

  isResourceCommand(): boolean {
    return false;
  }

  listForkPoints(): [] {
    return [];
  }

  async fork(): Promise<void> {
    throw new Error("The mock gateway has no saved session branches.");
  }

  async compact(): Promise<SessionCompactionResult> {
    throw new Error("The mock gateway has no persistent session to compact.");
  }

  async newSession(): Promise<void> {}

  async resumeSession(): Promise<void> {
    throw new Error("The mock gateway has no saved sessions.");
  }

  setMode(_mode: PermissionMode): void {}

  getPlythStats(): SessionPredictionStats {
    return {
      eligibleCommands: 0,
      predictedCommands: 0,
      invalidPredictions: 0,
      specificPredictions: 0,
      durationMs: 0,
      durationSamples: 0,
      verdicts: { hit: 0, miss: 0, vague: 0, none: 0, unscorable: 0 },
    };
  }

  async inspectGitChanges(): Promise<string> {
    return "Git inspection is unavailable in mock mode.";
  }

  getAutoInterrogate(): { enabled: boolean; autoFix: boolean } {
    return { enabled: false, autoFix: false };
  }

  setAutoInterrogate(): void {}

  async interrogateChanges(): Promise<string> {
    return "Adversarial interrogation is unavailable in mock mode.";
  }

  async reviewGitChanges(_options?: {
    focus?: "simplicity";
    taskContext?: string;
    paths?: string[];
  }): Promise<string> {
    return "Code review is unavailable in mock mode.";
  }

  async exploreReadOnly(_task: string): Promise<string> {
    return "Read-only exploration is unavailable in mock mode.";
  }

  async architectReadOnly(_task: string): Promise<string> {
    return "Read-only architecture proposals are unavailable in mock mode.";
  }

  listSubagents(): SubagentProfile[] {
    return [];
  }

  async runSubagent(): Promise<string> {
    throw new Error("Configured subagents are unavailable in mock mode.");
  }

  async listRepositoryInstructions(): Promise<string[]> {
    return [];
  }

  getUndoPreview(): string {
    return "No reversible Rook file edit is available in this session.";
  }

  async undoLastFileChange(): Promise<string> {
    return this.getUndoPreview();
  }

  getPermissionDecisions(): PermissionDecision[] {
    return [];
  }

  setExternalAccessPrompt(): void {}

  getExternalAccessGrants(): ExternalAccessGrant[] {
    return [];
  }

  getSessionPermissionGrants(): SessionPermissionGrant[] {
    return [];
  }

  revokeExternalAccessGrant(): boolean {
    return false;
  }

  getActiveTools(): string[] {
    return [];
  }

  subscribe(handler: (event: AgentEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async dispose(): Promise<void> {
    this.handlers.clear();
  }
}
