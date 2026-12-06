/**
 * Pipe-mode editor submit hook for immediate extension command dispatch.
 *
 * While an Antigravity pipe turn runs inside `pi.on("input")`, Pi's own `Agent`
 * is idle (`session.isStreaming === false`) and `InteractiveMode.run()` is
 * awaiting `session.prompt()`. Built-in commands and `!bash` already run in
 * `defaultEditor.onSubmit`, whereas extension commands like `/usage` would
 * otherwise be pushed into `pendingUserInputs` until the turn finishes.
 *
 * Wrapping `onSubmit` on the turn's active editor lets extension commands
 * dispatch immediately via `pi.sendUserMessage(text, { expandPromptTemplates: true })`,
 * which executes `AgentSession._tryExecuteExtensionCommand` without starting
 * Pi's agent loop.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EditorComponent } from "@earendil-works/pi-tui";

function isExtensionCommand(pi: ExtensionAPI, text: string): boolean {
  if (!text.startsWith("/")) return false;
  const spaceIndex = text.indexOf(" ");
  const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
  if (!commandName) return false;
  return pi.getCommands().some(
    (command) => command.source === "extension" && command.name === commandName
  );
}

/**
 * Intercept `onSubmit` on the active pipe-mode editor so extension commands
 * (such as `/usage`) run immediately while an Antigravity turn is active.
 */
export function attachPipeSubmitHook(editor: EditorComponent, pi: ExtensionAPI): void {
  let hostOnSubmit = editor.onSubmit;

  const wrappedOnSubmit = (text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (isExtensionCommand(pi, trimmed)) {
      editor.addToHistory?.(trimmed);
      pi.sendUserMessage(trimmed, { expandPromptTemplates: true });
      return;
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
