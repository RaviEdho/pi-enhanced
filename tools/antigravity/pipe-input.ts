/**
 * Pipe-mode editor input, command dispatch, steering hold, and follow-up queue.
 *
 * While an Antigravity turn runs inside `pi.on("input")`, Pi's own `Agent` is
 * idle (`session.isStreaming === false`). Wrapping the turn's active editor
 * (`CustomEditor` / `PlanModeEditor`) via `showBorderSpinner`:
 *  - executes extension commands (e.g. `/usage`) immediately via
 *    `pi.sendUserMessage(cmd, { expandPromptTemplates: true })`
 *  - lets built-in commands (`/model`, `/thinking`, ...) and `!bash` run
 *    through Pi's host `onSubmit` immediately
 *  - routes `Enter` submissions to mid-turn steering (`Conversation.steer` via
 *    concurrent `session/prompt`, holding them visually as `Steering:` only
 *    while startup or a permission/elicitation prompt blocks)
 *  - routes `Alt+Enter` (`app.message.followUp`) to a client-side follow-up
 *    queue displayed above the editor, with `Alt+Up` (`app.message.dequeue`)
 *    and `Esc` restoring queued messages back to the editor.
 */

import { keyText, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, TruncatedText, type EditorComponent } from "@earendil-works/pi-tui";

const PENDING_WIDGET_KEY = "antigravity-pending";

const EXACT_BUILTIN_COMMANDS = new Set([
  "/settings",
  "/scoped-models",
  "/share",
  "/copy",
  "/session",
  "/changelog",
  "/hotkeys",
  "/fork",
  "/clone",
  "/tree",
  "/trust",
  "/logout",
  "/new",
  "/reload",
  "/debug",
  "/arminsayshi",
  "/dementedelves",
  "/resume",
  "/quit",
]);

const PREFIX_BUILTIN_COMMANDS = [
  "/model",
  "/thinking",
  "/export",
  "/import",
  "/bug",
  "/name",
  "/login",
];

/** Parse `/compact` or `/compact <instructions>` when submitted in pipe mode. */
export function parseCompactCommand(text: string): { instructions?: string } | undefined {
  const trimmed = text.trim();
  if (trimmed === "/compact") return {};
  if (trimmed.startsWith("/compact ")) {
    const instructions = trimmed.slice("/compact ".length).trim();
    return instructions ? { instructions } : {};
  }
  return undefined;
}

export interface HeldSteer {
  text: string;
  displayed: boolean;
}

interface ActionCapableEditor extends EditorComponent {
  actionHandlers?: Map<string, () => void>;
  keybindings?: { getKeys?: (action: string) => string[] };
  onEscape?: () => void;
}

const heldSteers: HeldSteer[] = [];
const queuedFollowUps: string[] = [];
let cachedDequeueKeyLabel: string | undefined;

function isBuiltInSlashCommand(text: string): boolean {
  if (EXACT_BUILTIN_COMMANDS.has(text)) return true;
  return PREFIX_BUILTIN_COMMANDS.some(
    (cmd) => text === cmd || text.startsWith(`${cmd} `)
  );
}

function isBashCommandInput(text: string): boolean {
  if (!text.startsWith("!")) return false;
  return text.replace(/^!+/, "").trim().length > 0;
}

function isExtensionCommand(pi: ExtensionAPI, text: string): boolean {
  if (!text.startsWith("/")) return false;
  const spaceIndex = text.indexOf(" ");
  const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
  if (!commandName) return false;
  return pi.getCommands().some(
    (command) => command.source === "extension" && command.name === commandName
  );
}

/** Update or clear the pending steering/follow-up widget above the editor. */
export function refreshPendingPipeWidget(ctx?: ExtensionContext): void {
  if (!ctx?.hasUI) return;
  if (heldSteers.length === 0 && queuedFollowUps.length === 0) {
    ctx.ui.setWidget(PENDING_WIDGET_KEY, undefined);
    return;
  }

  const steers = heldSteers.map((item) => item.text);
  const followUps = [...queuedFollowUps];
  const dequeueKey = cachedDequeueKeyLabel || keyText("app.message.dequeue") || "alt+up";

  ctx.ui.setWidget(
    PENDING_WIDGET_KEY,
    (_tui, theme) => {
      const container = new Container();
      for (const text of steers) {
        container.addChild(new TruncatedText(theme.fg("dim", `Steering: ${text}`), 1, 0));
      }
      for (const text of followUps) {
        container.addChild(new TruncatedText(theme.fg("dim", `Follow-up: ${text}`), 1, 0));
      }
      container.addChild(
        new TruncatedText(theme.fg("dim", `↳ ${dequeueKey} to edit all queued messages`), 1, 0)
      );
      return container;
    },
    { placement: "aboveEditor" }
  );
}

export function holdPipeSteer(
  text: string,
  ctx?: ExtensionContext,
  options: { displayed?: boolean } = {}
): void {
  heldSteers.push({ text, displayed: Boolean(options.displayed) });
  refreshPendingPipeWidget(ctx);
}

export function drainHeldPipeSteers(ctx?: ExtensionContext): HeldSteer[] {
  if (heldSteers.length === 0) return [];
  const drained = heldSteers.splice(0, heldSteers.length);
  refreshPendingPipeWidget(ctx);
  return drained;
}

export function enqueuePipeFollowUp(text: string, ctx?: ExtensionContext): void {
  queuedFollowUps.push(text);
  refreshPendingPipeWidget(ctx);
}

export function hasQueuedPipeFollowUps(): boolean {
  return queuedFollowUps.length > 0;
}

export function hasPendingPipeMessages(): boolean {
  return heldSteers.length > 0 || queuedFollowUps.length > 0;
}

export function shiftPipeFollowUp(ctx?: ExtensionContext): string | undefined {
  if (queuedFollowUps.length === 0) return undefined;
  const next = queuedFollowUps.shift();
  refreshPendingPipeWidget(ctx);
  return next;
}

export function drainAllPipeFollowUps(ctx?: ExtensionContext): string[] {
  if (queuedFollowUps.length === 0) return [];
  const drained = queuedFollowUps.splice(0, queuedFollowUps.length);
  refreshPendingPipeWidget(ctx);
  return drained;
}

/**
 * Restore any held steers and queued follow-ups back into the editor so the
 * user can edit or discard them. Returns the number of restored messages.
 */
export function restorePipeQueuesToEditor(
  ctx: ExtensionContext,
  options: { silentIfEmpty?: boolean } = {}
): number {
  const steers = heldSteers.splice(0, heldSteers.length).map((item) => item.text);
  const followUps = queuedFollowUps.splice(0, queuedFollowUps.length);
  const allQueued = [...steers, ...followUps];

  refreshPendingPipeWidget(ctx);
  if (allQueued.length === 0) {
    if (!options.silentIfEmpty && ctx.hasUI) {
      ctx.ui.notify("No queued messages to restore", "info");
    }
    return 0;
  }

  if (ctx.hasUI) {
    const current = ctx.ui.getEditorText().trim();
    const combined = [...allQueued, current].filter(Boolean).join("\n\n");
    ctx.ui.setEditorText(combined);
    ctx.ui.notify(
      `Restored ${allQueued.length} queued message${allQueued.length > 1 ? "s" : ""} to editor`,
      "info"
    );
  }
  return allQueued.length;
}

export function clearPipeQueues(ctx?: ExtensionContext): void {
  heldSteers.length = 0;
  queuedFollowUps.length = 0;
  refreshPendingPipeWidget(ctx);
}

export interface PipeEditorHookOptions {
  onSteer: (text: string) => void;
  onAbort: () => void;
  onCompact?: (instructions?: string) => void;
}

const IDLE_COMPACT_HOOKED = Symbol.for("pi-enhanced:antigravity-idle-compact-hook");

/**
 * Intercept `/compact` in Pi's idle TUI editor when Antigravity pipe mode is
 * armed, because `InteractiveMode.defaultEditor.onSubmit` otherwise intercepts
 * `/compact` before `pi.on("input")` and fails on Pi's empty message history.
 */
export function attachIdlePipeCompactHook(
  editor: EditorComponent,
  isArmed: () => boolean,
  onCompact: (instructions?: string) => void
): void {
  const tagged = editor as EditorComponent & { [IDLE_COMPACT_HOOKED]?: boolean };
  if (tagged[IDLE_COMPACT_HOOKED]) return;
  tagged[IDLE_COMPACT_HOOKED] = true;

  let hostOnSubmit = editor.onSubmit;
  const wrappedOnSubmit = (text: string): void => {
    const trimmed = text.trim();
    if (trimmed && isArmed()) {
      const compact = parseCompactCommand(trimmed);
      if (compact) {
        editor.addToHistory?.(trimmed);
        onCompact(compact.instructions);
        return;
      }
    }
    hostOnSubmit?.(text);
  };

  Object.defineProperty(editor, "onSubmit", {
    get: () => wrappedOnSubmit,
    set: (fn: ((text: string) => void) | undefined) => {
      if (fn !== wrappedOnSubmit) hostOnSubmit = fn;
    },
    configurable: true,
    enumerable: true,
  });
}

/**
 * Attach `onSubmit`, `app.message.followUp`, `app.message.dequeue`, and
 * `onEscape` hooks to the turn's custom editor inside `showBorderSpinner`.
 */
export function attachPipeEditorHooks(
  editor: EditorComponent,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: PipeEditorHookOptions
): void {
  let hostOnSubmit = editor.onSubmit;

  const dispatchCommandOrHost = (text: string): boolean => {
    if (isBashCommandInput(text) || isBuiltInSlashCommand(text)) {
      hostOnSubmit?.(text);
      return true;
    }
    if (isExtensionCommand(pi, text)) {
      editor.addToHistory?.(text);
      pi.sendUserMessage(text, { expandPromptTemplates: true });
      return true;
    }
    return false;
  };

  const wrappedOnSubmit = (text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const compact = parseCompactCommand(trimmed);
    if (compact) {
      editor.addToHistory?.(trimmed);
      options.onCompact?.(compact.instructions);
      return;
    }
    if (dispatchCommandOrHost(trimmed)) return;
    editor.addToHistory?.(trimmed);
    options.onSteer(trimmed);
  };

  Object.defineProperty(editor, "onSubmit", {
    get: () => wrappedOnSubmit,
    set: (fn: ((text: string) => void) | undefined) => {
      if (fn !== wrappedOnSubmit) hostOnSubmit = fn;
    },
    configurable: true,
    enumerable: true,
  });

  const capable = editor as ActionCapableEditor;
  const hostKeys = capable.keybindings?.getKeys?.("app.message.dequeue");
  if (Array.isArray(hostKeys) && hostKeys.length > 0) {
    cachedDequeueKeyLabel = hostKeys.join("/");
  }
  const actions = capable.actionHandlers;
  if (actions instanceof Map) {
    let hostDequeue = actions.get("app.message.dequeue");

    const wrappedFollowUp = (): void => {
      const text = (editor.getExpandedText?.() ?? editor.getText()).trim();
      if (!text) return;
      editor.setText("");
      if (parseCompactCommand(text)) {
        editor.addToHistory?.(text);
        enqueuePipeFollowUp(text, ctx);
        return;
      }
      if (dispatchCommandOrHost(text)) return;
      editor.addToHistory?.(text);
      enqueuePipeFollowUp(text, ctx);
    };

    const wrappedDequeue = (): void => {
      if (hasPendingPipeMessages()) {
        restorePipeQueuesToEditor(ctx);
        return;
      }
      hostDequeue?.();
    };

    const origSet = actions.set.bind(actions);
    actions.set = (action: string, handler: () => void) => {
      if (action === "app.message.followUp") {
        return origSet(action, wrappedFollowUp);
      }
      if (action === "app.message.dequeue") {
        if (handler !== wrappedDequeue) hostDequeue = handler;
        return origSet(action, wrappedDequeue);
      }
      return origSet(action, handler);
    };
    origSet("app.message.followUp", wrappedFollowUp);
    origSet("app.message.dequeue", wrappedDequeue);
  }

  const prevEscape = capable.onEscape;
  capable.onEscape = () => {
    if (editor.getText().trimStart().startsWith("!")) {
      prevEscape?.();
      return;
    }
    restorePipeQueuesToEditor(ctx, { silentIfEmpty: true });
    options.onAbort();
  };
}
