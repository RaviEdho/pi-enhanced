import { homedir } from "node:os";
import { sep } from "node:path";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { matchesKey, SelectList, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  getSelectListTheme,
  keyHint,
  type ExtensionCommandContext,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { DialogFrame } from "../../ux/dialog.ts";
import type { AntigravityToolPermission } from "../../ux/settings/types.ts";
import { AGY_PROVIDER_ID, type AgyModelEntry } from "./catalog.ts";
import type { TuiFlowSession } from "./lifecycle.ts";
import type { PluginStatus } from "./plugin-sync.ts";
import type { AgyDetection } from "./types.ts";

export type AntigravityDialogAction =
  | "login"
  | "account"
  | "refresh"
  | "tool-permission"
  | "resume"
  | "sync"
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
  activeProfile: string;
  profileCount: number;
  models: AgyModelEntry[];
  pluginStatus: PluginStatus;
  toolPermission: AntigravityToolPermission;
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
    const signedOutActions: AntigravityDialogActionItem[] = [
      { value: "login", label: "Sign in", description: "Authenticate via agy login" },
    ];
    if (state.profileCount > 1 || state.activeProfile !== "default") {
      signedOutActions.push({
        value: "account",
        label: "Switch account",
        description: `Current: ${state.activeProfile} (${state.profileCount} profiles)`,
      });
    }
    return signedOutActions;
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

  actions.push({
    value: "account",
    label: "Account",
    description:
      state.profileCount > 1
        ? `Current: ${state.activeProfile} (${state.profileCount} profiles)`
        : `Current: ${state.activeProfile} · switch or add profile`,
  });

  if (state.pipeArmed) {
    actions.push({
      value: "resume",
      label: "Resume session",
      description: "Attach pipe mode to an existing session",
    });
    if (state.boundSessionId) {
      actions.push({
        value: "sync",
        label: "Sync session",
        description: "Pull turns run outside Pi via ACP session/load",
      });
    }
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

  actions.push({
    value: "tool-permission",
    label: "Tool permission",
    description: `Current: ${state.toolPermission}`,
  });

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

function formatCompactPath(targetPath: string): string {
  const home = homedir();
  if (!home) return targetPath;
  if (targetPath === home) return "~";
  if (targetPath.startsWith(`${home}${sep}`)) {
    return `~${targetPath.slice(home.length)}`;
  }
  return targetPath;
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
  if (state.profileCount > 1 || state.activeProfile !== "default") {
    lines.push(`Account: ${state.activeProfile} (${state.profileCount} profiles)`);
  }
  if (detection.auth?.supported) {
    lines.push(`Auth: ${detection.auth.signedIn ? (detection.auth.summary ?? "signed in") : "not signed in"}`);
  }
  lines.push(`Models: ${models.length > 0 ? `${models.length} selectable via /model` : "none discovered"}`);
  lines.push(`Pipe mode: ${pipeArmed ? "armed (Antigravity model selected)" : "off"}`);
  lines.push(`Execution mode: ${planMode ? "plan (ACP modeId: plan)" : "implement"}`);
  lines.push(`Tool permission: ${detection.effectiveToolPermission ?? state.toolPermission}`);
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

    const pushStyledField = (label: string, styledValue: string) => {
      const prefix = `${this.theme.fg("dim", `${label}:`)} `;
      const styled = `${prefix}${styledValue}`;
      for (const line of wrapTextWithAnsi(styled, contentWidth)) {
        content.push(`  ${line}`);
      }
    };

    const pushField = (
      label: string,
      value: string,
      valueTone: "text" | "muted" | "warning" | "error" | "success" = "text"
    ) => {
      pushStyledField(label, this.theme.fg(valueTone, value));
    };

    if (this.state.notice?.text) {
      pushWrapped(this.state.notice.text, noticeTone(this.state.notice.level));
      content.push("");
    }

    const cliLabel = `${detection.command}${detection.version ? ` (${detection.version})` : ""}`;
    const acpStatus = detection.supportsAcp
      ? this.theme.fg("muted", "ACP available")
      : this.theme.fg("warning", "ACP unavailable (headless fallback)");
    pushStyledField("CLI", `${this.theme.fg("text", cliLabel)}${this.theme.fg("dim", " · ")}${acpStatus}`);

    if (this.state.profileCount > 1 || this.state.activeProfile !== "default") {
      pushField(
        "Account",
        `${this.state.activeProfile} (${this.state.profileCount} profile${this.state.profileCount === 1 ? "" : "s"})`,
        "text"
      );
    }

    if (detection.auth?.supported) {
      if (detection.auth.signedIn) {
        pushField("Auth", detection.auth.summary ?? "signed in", "success");
      } else {
        pushField("Auth", "not signed in", "warning");
      }
    } else {
      pushField("Auth", "status unavailable (run Sign in to authenticate)", "muted");
    }

    pushField(
      "Models",
      models.length > 0 ? `${models.length} selectable via /model` : "none discovered",
      models.length > 0 ? "text" : "muted"
    );

    const pipeLabel = pipeArmed
      ? this.theme.fg("success", "pipe armed")
      : this.theme.fg("muted", "pipe off");
    const execLabel = this.theme.fg("muted", planMode ? "plan (ACP)" : "implement");
    pushStyledField("Mode", `${pipeLabel}${this.theme.fg("dim", " · ")}${execLabel}`);

    const effectivePermission = detection.effectiveToolPermission ?? this.state.toolPermission;
    const permissionSummary =
      effectivePermission === "always-proceed"
        ? "always-proceed (no approval prompts)"
        : effectivePermission === "strict"
          ? "strict (ask before every tool)"
          : `${effectivePermission} (ask before writes/commands)`;
    pushField(
      "Permissions",
      permissionSummary,
      effectivePermission === "always-proceed" ? "warning" : "text"
    );

    if (detection.policy) {
      const policyParts = [
        `mode=${detection.policy.agentMode ?? "default"}`,
        `non-workspace=${detection.policy.allowNonWorkspaceAccess ? "on" : "off"}`,
      ];
      if (!detection.supportsCliDirName && detection.policy.toolPermission) {
        policyParts.unshift(`permission=${detection.policy.toolPermission}`);
      }
      pushField("agy Policy", policyParts.join(", "), "muted");
    } else {
      pushField("agy Policy", "agy defaults (no settings.json)", "muted");
    }

    const pluginPath = formatCompactPath(pluginStatus.targetDir);
    pushField(
      "Plugin",
      pluginStatus.synced
        ? `synced (${pluginPath})`
        : pluginStatus.installed
          ? `out of sync (${pluginPath})`
          : "not installed",
      pluginStatus.synced ? "text" : "muted"
    );

    if (!signedOut) {
      const sessionLabel = boundSessionId
        ? `${boundSessionId}${boundModel ? ` (${boundModel})` : ""}`
        : pendingForkSessionId
          ? `none — next turn forks ${pendingForkSessionId}${boundModel ? ` (${boundModel})` : ""}`
          : "none — next turn starts one";
      pushField("Session", sessionLabel, "muted");

      if (this.state.forkedSession) {
        const forkNote = pendingForkSessionId
          ? "inherits parent context via session/fork on next turn"
          : boundSessionId
            ? "using its own Antigravity session"
            : "starts its own Antigravity session";
        pushField("Fork", forkNote, "muted");
      }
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
        `Select a ${AGY_PROVIDER_ID}/* model in /model, or set subagent.model.`,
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
      hints: [
        keyHint("tui.select.confirm", "select"),
        keyHint("tui.select.cancel", "close"),
      ],
    });
  }
}

/**
 * Show the Antigravity status and action dialog, mounting inside an active
 * `TuiFlowSession` when provided so menu actions never close and reopen the
 * TUI dialog, and falling back to Pi's native selector outside TUI mode.
 */
export async function showAntigravityDialog(
  ctx: ExtensionCommandContext,
  state: AntigravityDialogState,
  flow?: TuiFlowSession
): Promise<AntigravityDialogAction | undefined> {
  if (flow) {
    return flow.showView<AntigravityDialogAction | undefined>(
      (done) => new AntigravityDialog(flow.tui, flow.theme, state, done, flow.keybindings),
      undefined
    );
  }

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
