import {
  Container,
  Text,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type {
  ExternalAccessChoice,
  ExternalAccessRequest,
} from "../pi/agent-gateway.js";
import type { TaskChecklistItem } from "../pi/task-checklist.js";
import { selectListTheme, tone } from "./theme.js";
import { formatTaskChecklist, safeTerminalText } from "./formatters.js";

export interface SlashCommandSuggestion {
  command: string;
  description: string;
}

export const BUILTIN_SLASH_COMMANDS: SlashCommandSuggestion[] = [
  { command: "/plan", description: "Enable read-only mode" },
  { command: "/build", description: "Enable workspace edits" },
  { command: "/mode", description: "Set plan or build mode" },
  { command: "/ask", description: "Ask a read-only one-turn question" },
  { command: "/model", description: "Choose a model" },
  { command: "/login", description: "Sign in to a provider" },
  { command: "/logout", description: "Sign out of a provider" },
  { command: "/settings", description: "Adjust thinking level" },
  {
    command: "/plyth",
    description: "Show status, enable/disable PLYTH, or control traces",
  },
  { command: "/new", description: "Start a new session" },
  { command: "/sessions", description: "Browse saved sessions" },
  { command: "/resume", description: "Resume a session" },
  { command: "/fork", description: "Fork the current session" },
  { command: "/compact", description: "Compact session context" },
  { command: "/skills", description: "List available skills" },
  { command: "/prompts", description: "List prompt templates" },
  {
    command: "/instructions",
    description: "Show applicable repository instruction files",
  },
  { command: "/steer", description: "Steer the current response" },
  { command: "/follow-up", description: "Queue a follow-up" },
  { command: "/permissions", description: "Review access grants" },
  { command: "/diff", description: "Review current Git changes" },
  {
    command: "/review",
    description:
      "Run a read-only review; simplicity questions complexity; --file scopes it",
  },
  {
    command: "/interrogate",
    description:
      "Run or toggle interrogation ([commit|branch|on|off|fix on|fix off|status])",
  },
  {
    command: "/bug",
    description: "<task> Activate bug-fix playbook & seed checklist",
  },
  {
    command: "/feature",
    description: "<task> Activate feature playbook & seed checklist",
  },
  {
    command: "/refactor",
    description: "<task> Activate refactor playbook & seed checklist",
  },
  { command: "/explore", description: "Research a question in fresh context" },
  {
    command: "/architect",
    description: "Propose an implementation in fresh context",
  },
  { command: "/agents", description: "List or invoke read-only subagents" },
  { command: "/undo", description: "Review or restore Rook's last file edit" },
  { command: "/memory", description: "Manage repository memory" },
  { command: "/help", description: "Show available commands" },
  { command: "/cancel", description: "Cancel the current response" },
  { command: "/exit", description: "Exit Rook" },
  { command: "/quit", description: "Exit Rook" },
];

export class FooterShortcuts implements Component {
  render(width: number): string[] {
    const shortcuts = [
      ["/", "Commands"],
      ["@", "Files"],
      ["#", "Context"],
      ["⑂", "Mode"],
    ];
    return [
      truncateToWidth(
        shortcuts
          .map(
            ([symbol, label]) =>
              `${tone("╭", "border")}─ ${tone(symbol!, "cyan", true)} ${label} ─${tone("╮", "border")}`,
          )
          .join("  "),
        Math.max(0, width),
      ),
    ];
  }

  invalidate(): void {}
}

export class BottomMargin implements Component {
  render(width: number): string[] {
    return [" ".repeat(Math.max(0, width))];
  }

  invalidate(): void {}
}

export class Header implements Component {
  constructor(
    private readonly cwd: string,
    private readonly branch: string | undefined,
  ) {}

  render(width: number): string[] {
    if (width <= 0) return [""];
    const brand = tone("rook", "text", true);
    const branch = this.branch ? tone(`⌁ ${this.branch}`, "blue") : "";
    const brandWidth = visibleWidth(brand);
    const branchWidth = visibleWidth(branch);
    const separators = branch ? 2 : 1;
    const pathWidth = Math.max(
      0,
      width - brandWidth - branchWidth - separators,
    );
    const path = compactPath(this.cwd, pathWidth);
    const remaining = Math.max(
      0,
      width - brandWidth - visibleWidth(path) - branchWidth,
    );
    const leftGap = Math.max(1, Math.floor(remaining / (branch ? 2 : 1)));
    const rightGap = branch ? Math.max(1, remaining - leftGap) : 0;
    const line = `${brand}${" ".repeat(leftGap)}${path}${" ".repeat(rightGap)}${branch}`;
    return [truncateToWidth(line, width)];
  }

  invalidate(): void {}
}

export function compactPath(path: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(path) <= maxWidth) return path;
  const tail = `…/${path.split(/[\\/]/).filter(Boolean).at(-1) ?? path}`;
  return truncateToWidth(tail, maxWidth, "…");
}

export class ExternalAccessPromptPanel implements Component {
  private request: ExternalAccessRequest | undefined;
  private selected = 0;
  private canApproveShell = false;
  private onChoose: ((choice: ExternalAccessChoice) => void) | undefined;

  constructor(
    private readonly onChange: () => void,
    private readonly availableRows: () => number,
  ) {}

  private choices(): { choice: ExternalAccessChoice; label: string }[] {
    if (this.request?.permissionResources) {
      return [
        { choice: "deny", label: "Deny" },
        ...(this.canApproveShell
          ? [
              { choice: "once" as const, label: "Allow once" },
              ...(this.request.rememberAllowed !== false
                ? [
                    {
                      choice: "session" as const,
                      label: "Allow these exact resources for this session",
                    },
                    {
                      choice: "always" as const,
                      label: "Remember these exact resources for this project",
                    },
                  ]
                : []),
            ]
          : []),
      ];
    }
    if (this.request?.access === "mcp") {
      return [
        { choice: "deny", label: "Deny MCP call" },
        { choice: "once", label: "Allow this call once" },
        {
          choice: "session",
          label: `Allow this tool from ${safeTerminalText(this.request.serverName)} for this session`,
        },
      ];
    }
    if (this.request?.access === "execute") {
      return [
        { choice: "deny", label: "Deny" },
        ...(this.canApproveShell
          ? [
              { choice: "once" as const, label: "Allow once" },
              {
                choice: "session" as const,
                label: "Allow this command for this session",
              },
            ]
          : []),
      ];
    }
    if (this.request?.access === "tool") {
      return [
        { choice: "deny", label: "Deny tool call" },
        { choice: "once", label: "Allow this call once" },
        {
          choice: "session",
          label: `Allow this tool from ${safeTerminalText(this.request.sourceName)} for this session`,
        },
      ];
    }
    return [
      { choice: "deny", label: "Deny" },
      { choice: "once", label: `Allow ${this.request?.access} once` },
      {
        choice: "session",
        label: `Allow ${this.request?.access} in folder for this session`,
      },
    ];
  }

  show(
    request: ExternalAccessRequest,
    onChoose: (choice: ExternalAccessChoice) => void,
  ): void {
    this.request = request;
    this.selected = 0;
    this.onChoose = onChoose;
  }

  clear(): void {
    this.request = undefined;
    this.onChoose = undefined;
  }

  render(width: number): string[] {
    if (!this.request || width <= 0) return [];
    const operation = this.request.access;
    let body =
      this.request.access === "mcp" || this.request.access === "tool"
        ? [
            tone(
              this.request.access === "mcp"
                ? `Rook recommends an MCP call · ${safeTerminalText(this.request.serverName)}`
                : `Unclassified tool call · ${safeTerminalText(this.request.sourceName)}`,
              "amber",
              true,
            ),
            ...wrapTextWithAnsi(
              tone(
                this.request.access === "mcp"
                  ? "This external MCP server may access data or perform actions outside Rook's workspace policy."
                  : "Rook has no policy classification for this registered tool. Review its arguments before allowing it.",
                "amber",
              ),
              width,
            ),
            ...wrapTextWithAnsi(
              `Tool: ${safeTerminalText(this.request.toolName)}`,
              width,
            ),
            ...(this.request.reason
              ? wrapTextWithAnsi(
                  `Why approval: ${safeTerminalText(this.request.reason)}`,
                  width,
                )
              : []),
            ...wrapTextWithAnsi(
              `Arguments: ${safeTerminalText(this.request.inputSummary)}`,
              width,
            ),
          ]
        : this.request.access === "execute"
          ? [
              tone("Run terminal command · bash", "amber", true),
              ...wrapTextWithAnsi(
                tone(
                  this.request.sandboxed
                    ? "Runs in an OS sandbox: writes are limited to the workspace and temporary directory; network access is disabled."
                    : "Runs on your host, NOT sandboxed: can access files outside the project, credentials, and network.",
                  "amber",
                ),
                width,
              ),
              ...wrapTextWithAnsi(
                `Why approval: ${safeTerminalText(this.request.reason ?? "Command needs review.")}`,
                width,
              ),
              ...wrapTextWithAnsi(
                `Command: ${JSON.stringify(this.request.command)}`,
                width,
              ),
              ...wrapTextWithAnsi(
                `Cwd: ${JSON.stringify(this.request.path)}`,
                width,
              ),
              `Timeout: ${this.request.timeoutSeconds}s · output: 2000 lines / 50 KiB to model`,
            ]
          : [
              tone(
                `External ${operation} access · ${safeTerminalText(this.request.toolName)}`,
                "amber",
                true,
              ),
              `${tone("Path:", "muted")} ${compactPath(
                safeTerminalText(this.request.path),
                Math.max(1, width - visibleWidth("Path: ")),
              )}`,
              `${tone("Folder:", "muted")} ${compactPath(
                safeTerminalText(this.request.folderPath),
                Math.max(1, width - visibleWidth("Folder: ")),
              )}`,
            ];
    if (this.request.permissionResources)
      body.push(
        ...this.request.permissionResources.flatMap((item) =>
          wrapTextWithAnsi(
            `Approval scope: ${safeTerminalText(item.action)} ${JSON.stringify(item.resource)}`,
            width,
          ),
        ),
      );
    this.canApproveShell = body.length + 6 <= this.availableRows();
    if (
      (this.request.permissionResources && !this.canApproveShell) ||
      (this.request.access === "execute" && !this.canApproveShell)
    ) {
      body = wrapTextWithAnsi(
        "Command cannot be fully reviewed at this terminal size. Enlarge the terminal or deny and request a shorter command.",
        width,
      );
    }
    const options =
      this.request.permissionResources && !this.canApproveShell
        ? [{ choice: "deny" as const, label: "Deny" }]
        : this.choices();
    const lines = [
      ...body,
      ...options.map((option, index) => {
        const label =
          index === this.selected ? `[${option.label}]` : option.label;
        return tone(
          `${index === this.selected ? "›" : " "} ${index + 1}. ${label}`,
          index === this.selected ? "text" : "muted",
          index === this.selected,
        );
      }),
      tone("↑/↓ choose · Enter confirm · Esc deny", "dim"),
    ];
    return lines.map((line) => truncateToWidth(line, width));
  }

  handleInput(data: string): void {
    if (!this.request || !this.onChoose) return;
    const options = this.choices();
    if (matchesKey(data, "escape")) {
      this.onChoose("deny");
      return;
    }
    if (matchesKey(data, "up")) {
      this.selected = (this.selected + options.length - 1) % options.length;
      this.onChange();
      return;
    }
    if (matchesKey(data, "down")) {
      this.selected = (this.selected + 1) % options.length;
      this.onChange();
      return;
    }
    if (matchesKey(data, "enter")) {
      this.onChoose(options[this.selected]?.choice ?? "deny");
      return;
    }
    const shortcut = Number(data);
    if (
      Number.isInteger(shortcut) &&
      shortcut >= 1 &&
      shortcut <= options.length
    ) {
      this.onChoose(options[shortcut - 1]!.choice);
    }
  }

  invalidate(): void {}
}

export class TaskChecklistPanel implements Component {
  private tasks: TaskChecklistItem[] = [];
  private rendered = new Text("", 1, 0);

  setTasks(tasks: TaskChecklistItem[]): void {
    this.tasks = tasks;
  }

  render(width: number): string[] {
    this.rendered.setText(formatTaskChecklist(this.tasks, width - 2));
    return this.rendered.render(width);
  }

  invalidate(): void {
    this.rendered.invalidate();
  }
}

export class SlashCommandSuggestionPanel implements Component {
  private suggestions: SlashCommandSuggestion[] = [];
  private selectedIndex = 0;

  setSuggestions(suggestions: SlashCommandSuggestion[]): void {
    this.suggestions = suggestions;
    this.selectedIndex = 0;
  }

  get isOpen(): boolean {
    return this.suggestions.length > 0;
  }

  selected(): SlashCommandSuggestion | undefined {
    return this.suggestions[this.selectedIndex];
  }

  moveSelection(direction: -1 | 1): void {
    if (!this.suggestions.length) return;
    this.selectedIndex =
      (this.selectedIndex + direction + this.suggestions.length) %
      this.suggestions.length;
  }

  render(width: number): string[] {
    if (width <= 0 || !this.suggestions.length) return [];
    const visibleCount = Math.min(5, this.suggestions.length);
    const firstIndex = Math.min(
      Math.max(0, this.selectedIndex - visibleCount + 1),
      this.suggestions.length - visibleCount,
    );
    return [
      tone("COMMANDS · Tab/Shift+Tab choose · Enter accept", "dim"),
      ...this.suggestions
        .slice(firstIndex, firstIndex + visibleCount)
        .map((suggestion, offset) => {
          const index = firstIndex + offset;
          const selected = index === this.selectedIndex;
          const command = safeTerminalText(suggestion.command);
          const description = safeTerminalText(suggestion.description);
          const line = `${selected ? "›" : " "} ${tone(command, selected ? "text" : "blue", selected)}  ${tone(description, "muted")}`;
          return truncateToWidth(line, width);
        }),
    ].map((line) => truncateToWidth(line, width));
  }

  invalidate(): void {}
}

export interface ModelPickerItem {
  value: string;
  label: string;
  provider: string;
  description?: string;
  current?: boolean;
}

export interface ModelProviderFolder {
  provider: string;
  models: ModelPickerItem[];
}

type ModelPickerRow =
  | { kind: "provider"; provider: string }
  | { kind: "model"; provider: string; model: ModelPickerItem };

export class SearchableModelList implements Component {
  readonly capturesViewportInput = true;
  private folders: ModelProviderFolder[];
  private expandedProviders: Set<string>;
  private rows: ModelPickerRow[] = [];
  private renderedRows: (ModelPickerRow | undefined)[] = [];
  private selectedIndex = 0;
  private readonly initialProvider: string;

  constructor(
    folders: ModelProviderFolder[],
    initialProvider: string,
    private readonly onSelect: (value: string) => void,
    private readonly onCancel: () => void,
    selectFirstModel = false,
  ) {
    this.folders = folders;
    this.initialProvider = initialProvider;
    this.expandedProviders = new Set([initialProvider]);
    this.rebuildRows();
    const currentModelIndex = this.rows.findIndex(
      (row) => row.kind === "model" && row.model.current,
    );
    if (currentModelIndex >= 0) this.selectedIndex = currentModelIndex;
    else if (selectFirstModel) {
      const firstModelIndex = this.rows.findIndex(
        (row) => row.kind === "model",
      );
      if (firstModelIndex >= 0) this.selectedIndex = firstModelIndex;
    }
  }

  setFolders(folders: ModelProviderFolder[], query: string): void {
    this.folders = folders;
    this.expandedProviders = query.trim()
      ? new Set(folders.map((folder) => folder.provider))
      : new Set([this.initialProvider]);
    this.rebuildRows();
    const firstModel = query.trim()
      ? this.rows.findIndex((row) => row.kind === "model")
      : -1;
    this.selectedIndex = firstModel >= 0 ? firstModel : 0;
  }

  private rebuildRows(): void {
    this.rows = [];
    for (const folder of this.folders) {
      this.rows.push({ kind: "provider", provider: folder.provider });
      if (this.expandedProviders.has(folder.provider)) {
        this.rows.push(
          ...folder.models.map((model) => ({
            kind: "model" as const,
            provider: folder.provider,
            model,
          })),
        );
      }
    }
    this.selectedIndex = Math.max(
      0,
      Math.min(this.selectedIndex, this.rows.length - 1),
    );
  }

  private rowKey(row: ModelPickerRow | undefined): string | undefined {
    if (!row) return undefined;
    return row.kind === "provider"
      ? `provider:${row.provider}`
      : `model:${row.model.value}`;
  }

  private toggleFolder(provider: string): void {
    const selectedKey = this.rowKey(this.rows[this.selectedIndex]);
    if (this.expandedProviders.has(provider)) {
      this.expandedProviders.delete(provider);
    } else {
      this.expandedProviders.add(provider);
    }
    this.rebuildRows();
    const preservedIndex = this.rows.findIndex(
      (row) => this.rowKey(row) === selectedKey,
    );
    const folderIndex = this.rows.findIndex(
      (row) => row.kind === "provider" && row.provider === provider,
    );
    this.selectedIndex = preservedIndex >= 0 ? preservedIndex : folderIndex;
  }

  private moveSelection(delta: number): void {
    if (this.rows.length === 0) return;
    this.selectedIndex =
      (this.selectedIndex + delta + this.rows.length) % this.rows.length;
  }

  private activateSelection(): void {
    const row = this.rows[this.selectedIndex];
    if (row?.kind === "provider") {
      this.toggleFolder(row.provider);
    } else if (row?.kind === "model") {
      this.onSelect(row.model.value);
    }
  }

  render(width: number): string[] {
    const maxVisible = 10;
    const start = Math.max(
      0,
      Math.min(
        this.selectedIndex - Math.floor(maxVisible / 2),
        this.rows.length - maxVisible,
      ),
    );
    const end = Math.min(start + maxVisible, this.rows.length);
    const visibleRows = this.rows.slice(start, end);
    const lines: string[] = [];
    this.renderedRows = [];
    if (this.rows.length === 0) {
      lines.push(tone("  No matching providers or models", "dim"));
      this.renderedRows.push(undefined);
      return lines;
    }
    if (start > 0) {
      lines.push(tone(`  ↑ ${start} earlier rows`, "dim"));
      this.renderedRows.push(undefined);
    }
    for (const [offset, row] of visibleRows.entries()) {
      const selected = start + offset === this.selectedIndex;
      if (row.kind === "provider") {
        const folder = this.folders.find(
          (candidate) => candidate.provider === row.provider,
        );
        const expanded = this.expandedProviders.has(row.provider);
        const icon = expanded ? "▾" : "▸";
        const label = `  ${selected ? "›" : " "} ${icon}  ${row.provider}/`;
        const count = tone(
          `${folder?.models.length ?? 0} ${(folder?.models.length ?? 0) === 1 ? "model" : "models"}`,
          "muted",
        );
        const line = `${selected ? selectListTheme.selectedText(label) : tone(label, "blue", true)}  ${count}`;
        lines.push(truncateToWidth(line, width));
      } else {
        const folder = this.folders.find(
          (candidate) => candidate.provider === row.provider,
        );
        const isLast = folder?.models.at(-1)?.value === row.model.value;
        const prefix = `      ${isLast ? "└─" : "├─"} `;
        const label = selected
          ? selectListTheme.selectedText(`${prefix}${row.model.label}`)
          : `${prefix}${row.model.label}`;
        const metadata = tone(row.model.description ?? "", "muted");
        const current = row.model.current
          ? tone("  ·  current", "green", true)
          : "";
        lines.push(truncateToWidth(`${label}  ${metadata}${current}`, width));
      }
      this.renderedRows.push(row);
    }
    if (end < this.rows.length) {
      lines.push(tone(`  ↓ ${this.rows.length - end} more rows`, "dim"));
      this.renderedRows.push(undefined);
    }
    return lines;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "up")) this.moveSelection(-1);
    else if (matchesKey(data, "down")) this.moveSelection(1);
    else if (matchesKey(data, "pageUp")) this.moveSelection(-10);
    else if (matchesKey(data, "pageDown")) this.moveSelection(10);
    else if (matchesKey(data, "enter")) this.activateSelection();
    else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.onCancel();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      const previous = this.selectedIndex;
      this.moveSelection(event.wheelDelta && event.wheelDelta < 0 ? 1 : -1);
      return { handled: true, render: previous !== this.selectedIndex };
    }
    const row = this.renderedRows[event.y];
    if (!row || event.button !== "left") return undefined;
    const rowIndex = this.rows.findIndex(
      (candidate) => this.rowKey(candidate) === this.rowKey(row),
    );
    if (rowIndex < 0) return undefined;
    this.selectedIndex = rowIndex;
    if (event.type === "press") {
      return { handled: true, focus: true, render: true };
    }
    if (event.type === "click") {
      if (row.kind === "provider") this.toggleFolder(row.provider);
      else this.onSelect(row.model.value);
      return { handled: true, render: true };
    }
    return undefined;
  }

  invalidate(): void {}
}

export class RoundedModal extends Container {
  render(width: number): string[] {
    const safeWidth = Math.max(2, width);
    const insideWidth = safeWidth - 2;
    const horizontal = "─".repeat(Math.max(0, safeWidth - 2));
    const content = super.render(insideWidth).map((line) => {
      const clipped = truncateToWidth(line, insideWidth);
      return `${tone("│", "border")}${clipped}${" ".repeat(Math.max(0, insideWidth - visibleWidth(clipped)))}${tone("│", "border")}`;
    });
    return [
      tone(`╭${horizontal}╮`, "border"),
      ...content,
      tone(`╰${horizontal}╯`, "border"),
    ];
  }

  handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    if (event.y <= 0 || event.y >= event.height - 1) return undefined;
    return super.handleMouse({
      ...event,
      x: event.x - 1,
      y: event.y - 1,
      width: Math.max(1, event.width - 2),
      height: Math.max(1, event.height - 2),
    });
  }
}

export class ModalSeparator implements Component {
  render(width: number): string[] {
    return [tone("─".repeat(width), "border")];
  }

  invalidate(): void {}
}
