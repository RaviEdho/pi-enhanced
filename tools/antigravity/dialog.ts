import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { matchesKey, SelectList, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  getSelectListTheme,
  keyHint,
  type ExtensionCommandContext,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { DialogFrame } from "../../ux/dialog.js";
import { AGY_PROVIDER_ID, type AgyModelEntry } from "./catalog.js";
import type { PluginStatus } from "./plugin-sync.js";
import type { AgyDetection } from "./types.js";

export type AntigravityDialogAction =
  | "login"
  | "refresh"
  | "resume"
  | "fork"
  | "detach"
  | "compact"
  | "plugin-install"
  | "plugin-reinstall"
  | "update"
  | "logout";

export interface AntigravityDialogActionItem {
  value: AntigravityDialogAction;
  label: string;
  description?: string;
}

export interface AntigravityDialogNotice {
  text: string;
  level?: "info" | "success" | "warning" | "error";
}

export interface AntigravityDialogState {
  detection: AgyDetection;
  models: AgyModelEntry[];
  pluginStatus: PluginStatus;
  pipeArmed: boolean;
  planMode: boolean;
  boundSessionId?: string;
  boundModel?: string;
  pendingForkSessionId?: string;
  forkedSession: boolean;
  notice?: AntigravityDialogNotice;
  selectedAction?: AntigravityDialogAction;
}

function isKnownSignedOut(detection: AgyDetection): boolean {
  return Boolean(detection.auth?.supported && !detection.auth.signedIn);
}

/** Build the contextual picker actions shown at the bottom of the Antigravity dialog. */
export function buildAntigravityDialogActions(state: AntigravityDialogState): AntigravityDialogActionItem[] {
  if (isKnownSignedOut(state.detection)) {
    return [{ value: "login", label: "Sign in", description: "Authenticate via agy login" }];
  }

  const actions: AntigravityDialogActionItem[] = [];
  if (!state.detection.auth?.supported) {
    actions.push({ value: "login", label: "Sign in", description: "Authenticate via agy login" });
  }

  actions.push({
    value: "refresh",
    label: "Refresh models",
    description: "Re-discover Antigravity models",
  });

  if (state.pipeArmed) {
    actions.push({
      value: "resume",
      label: "Resume session",
      description: "Attach pipe mode to an existing session",
    });
    if (state.boundSessionId || state.pendingForkSessionId) {
      actions.push({
        value: "fork",
        label: "Fork session",
        description: "Branch the current Antigravity session",
      });
      actions.push({
        value: "detach",
        label: "Detach session",
        description: "Start a fresh session on the next turn",
      });
    }
    actions.push({
      value: "compact",
      label: "Compact session",
      description: "Compact the active Antigravity session",
    });
  }

  if (state.pluginStatus.synced) {
    actions.push({
      value: "plugin-reinstall",
      label: "Reinstall plugin",
      description: "Cleanly reinstall pi-enhanced Compressor/Scout hooks for agy",
    });
  } else if (state.pluginStatus.installed) {
    actions.push({
      value: "plugin-install",
      label: "Sync plugin",
      description: "Re-sync pi-enhanced Compressor/Scout hooks to agy",
    });
  } else {
    actions.push({
      value: "plugin-install",
      label: "Install plugin",
      description: "Sync pi-enhanced Compressor/Scout hooks to agy",
    });
  }

  actions.push({
    value: "update",
    label: "Update CLI",
    description: "Update the agy CLI via agy update",
  });
  actions.push({
    value: "logout",
    label: "Sign out",
    description: "Run agy logout, clear cached models, and remove plugin",
  });

  return actions;
}

function noticeTone(level: AntigravityDialogNotice["level"]): "success" | "warning" | "error" | "accent" {
  switch (level) {
    case "success":
      return "success";
    case "warning":
      return "warning";
    case "error":
      return "error";
    default:
      return "accent";
  }
}

function formatPlainSummary(state: AntigravityDialogState): string {
  const { detection, models, pluginStatus, pipeArmed, planMode } = state;
  const lines: string[] = [];
  if (state.notice?.text) {
    lines.push(state.notice.text);
    lines.push("");
  }
  lines.push(`CLI: ${detection.command}${detection.version ? ` (${detection.version})` : ""}`);
  lines.push(`ACP: ${detection.supportsAcp ? "available" : "unavailable (headless fallback)"}`);
  if (detection.auth?.supported) {
    lines.push(`Auth: ${detection.auth.signedIn ? (detection.auth.summary ?? "signed in") : "not signed in"}`);
  }
  lines.push(`Models: ${models.length > 0 ? `${models.length} selectable via /model` : "none discovered"}`);
  lines.push(`Pipe mode: ${pipeArmed ? "armed (Antigravity model selected)" : "off"}`);
  lines.push(`Execution mode: ${planMode ? "plan (ACP modeId: plan)" : "implement"}`);
  lines.push(
    `Plugin: ${
      pluginStatus.synced
        ? `synced (${pluginStatus.targetDir})`
        : pluginStatus.installed
          ? `installed, out of sync (${pluginStatus.targetDir})`
          : "not installed"
    }`
  );
  return lines.join("\n");
}

/** Interactive status and action hub for `/antigravity`. */
export class AntigravityDialog implements Component {
  readonly capturesViewportInput = true;
  private readonly frame: DialogFrame;
  private readonly actions: AntigravityDialogActionItem[];
  private readonly list: SelectList;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly state: AntigravityDialogState,
    private readonly onDone: (action: AntigravityDialogAction | undefined) => void,
    private readonly keybindings?: KeybindingsManager
  ) {
    this.frame = new DialogFrame(tui, theme);
    this.actions = buildAntigravityDialogActions(state);
    this.list = new SelectList(
      this.actions,
      Math.max(1, this.actions.length),
      getSelectListTheme(),
      { minPrimaryColumnWidth: 18, maxPrimaryColumnWidth: 24 }
    );
    if (state.selectedAction) {
      const idx = this.actions.findIndex((item) => item.value === state.selectedAction);
      if (idx >= 0) this.list.setSelectedIndex(idx);
    }
    this.list.onSelect = (item) => onDone(item.value as AntigravityDialogAction);
    this.list.onCancel = () => onDone(undefined);
  }

  invalidate(): void {
    this.list.invalidate();
  }

  handleInput(data: string): void {
    if (this.frame.handleInput(data)) return;
    if (data === "\x03" || data.toLowerCase() === "q" || this.keybindings?.matches(data, "app.interrupt")) {
      this.onDone(undefined);
      return;
    }
    this.list.handleInput(matchesKey(data, "tab") ? "\x1b[B" : data);
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const row = this.frame.actionRowAt(event.y);
    if (row !== undefined) {
      return this.list.handleMouse({
        ...event,
        x: event.x - 2,
        y: row,
        height: this.actions.length,
      });
    }
    return this.frame.handleMouse(event);
  }

  render(width: number): string[] {
    const { detection, models, pluginStatus, pipeArmed, planMode, boundSessionId, boundModel, pendingForkSessionId } =
      this.state;
    const signedOut = isKnownSignedOut(detection);
    const contentWidth = Math.max(1, width - 4);
    const content: string[] = [];

    const pushWrapped = (text: string, tone: "text" | "muted" | "dim" | "warning" | "error" | "success" | "accent") => {
      for (const line of wrapTextWithAnsi(text, contentWidth)) {
        content.push(`  ${this.theme.fg(tone, line)}`);
      }
    };

    const pushField = (
      label: string,
      value: string,
      valueTone: "text" | "muted" | "warning" | "error" | "success" = "text"
    ) => {
      const prefix = `${this.theme.fg("dim", `${label}:`)} `;
      const styled = `${prefix}${this.theme.fg(valueTone, value)}`;
      for (const line of wrapTextWithAnsi(styled, contentWidth)) {
        content.push(`  ${line}`);
      }
    };

    if (this.state.notice?.text) {
      pushWrapped(this.state.notice.text, noticeTone(this.state.notice.level));
      content.push("");
    }

    pushField("CLI", `${detection.command}${detection.version ? ` (${detection.version})` : ""}`);
    pushField(
      "ACP",
      detection.supportsAcp ? "available" : "unavailable (headless fallback)",
      detection.supportsAcp ? "text" : "warning"
    );

    if (detection.auth?.supported) {
      if (detection.auth.signedIn) {
        pushField("Auth", detection.auth.summary ?? "signed in", "success");
      } else {
        pushField("Auth", "not signed in", "warning");
      }
    } else {
      pushField("Auth", "status unavailable (run Sign in to authenticate)", "muted");
    }

    if (detection.policy) {
      pushField(
        "Policy",
        `toolPermission=${detection.policy.toolPermission ?? "(default)"}, ` +
          `agentMode=${detection.policy.agentMode ?? "(default)"}, ` +
          `allowNonWorkspaceAccess=${detection.policy.allowNonWorkspaceAccess ?? false}`,
        "muted"
      );
    } else {
      pushField("Policy", "~/.gemini/antigravity-cli/settings.json not found (agy defaults apply)", "muted");
    }

    pushField(
      "Models",
      models.length > 0 ? `${models.length} selectable via /model` : "none discovered",
      models.length > 0 ? "text" : "muted"
    );
    pushField(
      "Pipe mode",
      pipeArmed ? "armed (Antigravity model selected)" : "off",
      pipeArmed ? "success" : "muted"
    );
    pushField("Execution mode", planMode ? "plan (ACP modeId: plan)" : "implement", "muted");

    pushField(
      "Plugin",
      pluginStatus.synced
        ? `synced (${pluginStatus.targetDir})`
        : pluginStatus.installed
          ? `installed, out of sync (${pluginStatus.targetDir})`
          : "not installed",
      pluginStatus.synced ? "text" : "muted"
    );

    const sessionLabel = boundSessionId
      ? `${boundSessionId}${boundModel ? ` (${boundModel})` : ""}`
      : pendingForkSessionId
        ? `none — next turn forks ${pendingForkSessionId}${boundModel ? ` (${boundModel})` : ""}`
        : "none — the next turn starts one";
    pushField("Session", sessionLabel, "muted");

    if (this.state.forkedSession) {
      const forkNote = pendingForkSessionId
        ? "inherits parent Antigravity context via session/fork on the next turn"
        : boundSessionId
          ? "using its own Antigravity session"
          : "starts its own Antigravity session";
      pushField("Fork", forkNote, "muted");
    }

    // Avoid duplicating the generic "not signed in" warning when Auth already flags it.
    const warnings = detection.warnings.filter(
      (warning) => !(signedOut && warning.toLowerCase().includes("not signed in"))
    );
    if (warnings.length > 0) {
      content.push("");
      for (const warning of warnings) {
        pushWrapped(`Warning: ${warning}`, "warning");
      }
    }

    if (signedOut) {
      content.push("");
      pushWrapped("Sign in with Google Antigravity to discover models and start chatting.", "muted");
    } else if (!pipeArmed) {
      content.push("");
      pushWrapped(
        `Select an ${AGY_PROVIDER_ID}/* model in /model to chat through Antigravity, ` +
          "or set subagent.model in /settings-enhanced.",
        "muted"
      );
    }

    const selectedValue = this.list.getSelectedItem()?.value;
    const selectedIndex = Math.max(
      0,
      this.actions.findIndex((item) => item.value === selectedValue)
    );
    const metadata = detection.version ? `agy ${detection.version}` : detection.command;

    return this.frame.render(width, {
      title: "Antigravity",
      metadata,
      content,
      actions: this.list.render(Math.max(1, width - 2)).map((line) => `  ${line}`),
      actionFocusLine: selectedIndex,
      preferFullBody: true,
      hints: [
        keyHint("tui.select.confirm", "select"),
        keyHint("tui.select.cancel", "close"),
      ],
    });
  }
}

/**
 * Show the Antigravity status and action dialog, falling back to Pi's native
 * selector outside TUI mode.
 */
export async function showAntigravityDialog(
  ctx: ExtensionCommandContext,
  state: AntigravityDialogState
): Promise<AntigravityDialogAction | undefined> {
  if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
    try {
      return await ctx.ui.custom<AntigravityDialogAction | undefined>((tui, theme, keybindings, done) =>
        new AntigravityDialog(tui, theme, state, done, keybindings)
      );
    } catch {
      // Fall back to native selector if custom rendering is unavailable.
    }
  }

  const actions = buildAntigravityDialogActions(state);
  const labels = actions.map((item) => item.label);
  const selected = await ctx.ui.select(`Antigravity\n\n${formatPlainSummary(state)}`, labels);
  if (!selected) return undefined;
  return actions.find((item) => item.label === selected)?.value;
}
