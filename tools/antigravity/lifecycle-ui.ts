/**
 * Native Pi TUI components and stdout parsers for Antigravity CLI lifecycle
 * flows (`install`, `update`, `login`).
 *
 * Keeps install, update, and login completely inside Pi's TUI without
 * suspending the terminal (`tui.stop()`), matching Pi's native `BorderedLoader`
 * and `LoginDialogComponent` (Codex-style OAuth) interaction patterns.
 */

import {
  Container,
  getKeybindings,
  hyperlink,
  Input,
  isFocusable,
  Loader,
  replaceControlCharacters,
  Spacer,
  stripTerminalSequences,
  Text,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  copyToClipboard,
  DynamicBorder,
  ExtensionSelectorComponent,
  keyHint,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";

const MAX_PROGRESS_HISTORY = 5;
const MAX_LINE_LENGTH = 160;
const SPINNER_PREFIX_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒|/-\\]+\s*/;
const CHECK_PREFIX_RE = /^[✓✔]\s*/;
const GLOG_PREFIX_RE = /^[IWEF]\d{4}\s/;

/** Strip ANSI escape sequences, control chars, and extra whitespace from a child output line. */
export function sanitizeProgressLine(raw: string): string {
  const plain = replaceControlCharacters(stripTerminalSequences(raw)).trim();
  if (!plain) return "";
  return plain.length > MAX_LINE_LENGTH ? `${plain.slice(0, MAX_LINE_LENGTH - 3)}...` : plain;
}

export interface ParsedProgressLine {
  kind: "step" | "done" | "ignore";
  text: string;
}

/**
 * Classify a stdout line from Google's official installer (`install.sh` /
 * `install.ps1`) or `agy update` into an active step update or completed step.
 */
export function parseProgressLine(raw: string): ParsedProgressLine {
  const clean = sanitizeProgressLine(raw);
  if (!clean || GLOG_PREFIX_RE.test(clean)) {
    return { kind: "ignore", text: "" };
  }
  if (CHECK_PREFIX_RE.test(clean)) {
    const text = clean.replace(CHECK_PREFIX_RE, "").trim();
    return text ? { kind: "done", text } : { kind: "ignore", text: "" };
  }
  if (SPINNER_PREFIX_RE.test(clean)) {
    const text = clean.replace(SPINNER_PREFIX_RE, "").trim();
    return text ? { kind: "step", text } : { kind: "ignore", text: "" };
  }
  // Skip noisy usage hints or shell snippet lines from the installer.
  if (
    clean.startsWith("rm ") ||
    clean.startsWith("Remove-Item ") ||
    clean.startsWith("export ") ||
    clean.startsWith("source ")
  ) {
    return { kind: "ignore", text: "" };
  }
  return { kind: "step", text: clean };
}

/**
 * Extract a concise, safe single-line error reason from official installer
 * stderr (`install.sh` / `install.ps1`). Never used on `agy` auth stderr.
 */
export function extractInstallerError(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/).map(sanitizeProgressLine).filter(Boolean);
  const preferred = lines.find((line) =>
    /^(Fatal|Error|Write Error|Security Halt|Extraction Error|\[ERROR\]):/i.test(line)
  );
  const candidate = preferred ?? lines[0];
  if (!candidate) return undefined;
  return candidate.replace(/^(Fatal|Error|\[ERROR\]):\s*/i, "").trim() || undefined;
}

/** Extract an `https://` sign-in URL emitted by `agy login` on stdout. */
export function extractAuthUrl(text: string): string | undefined {
  const clean = stripTerminalSequences(text);
  const matches = clean.match(/https:\/\/[^\s"'<>]+/g);
  if (!matches) return undefined;
  for (const raw of matches) {
    const trimmed = raw.replace(/[),.;]+$/, "");
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" && parsed.hostname) {
        return parsed.toString();
      }
    } catch {
      // Ignore malformed candidates.
    }
  }
  return undefined;
}

export interface LoginOutputSignals {
  url?: string;
  manualFallbackNote?: string;
  requestsCode?: boolean;
  waitingBrowser?: boolean;
}

/** Inspect stdout text from `agy login` for URL, browser wait, or manual code prompt. */
export function parseLoginOutput(text: string): LoginOutputSignals {
  const clean = stripTerminalSequences(text);
  const signals: LoginOutputSignals = {};
  const url = extractAuthUrl(clean);
  if (url) signals.url = url;

  const lower = clean.toLowerCase();
  if (
    lower.includes("paste the authorization code") ||
    lower.includes("enter the authorization code") ||
    lower.includes("paste the code")
  ) {
    signals.requestsCode = true;
  }
  if (lower.includes("switching to manual code entry") || lower.includes("no graphical display")) {
    signals.manualFallbackNote = "Browser sign-in isn't available here; switched to manual code entry.";
  }
  if (
    lower.includes("waiting for sign-in") ||
    lower.includes("opening your browser")
  ) {
    signals.waitingBrowser = true;
  }
  return signals;
}

export interface AgyFlowView extends Component {
  handleInput?: (data: string) => void;
  dispose?: () => void;
}

/**
 * Persistent single-dialog host for multi-step Antigravity TUI flows
 * (consent -> install -> verify -> sign-in method -> login -> model discovery).
 *
 * Swapping views inside one `ctx.ui.custom` component keeps the user inside the
 * TUI dialog continuously without ever closing and flashing back to the editor
 * between steps.
 */
export class AgyFlowHost extends Container implements Component, Focusable {
  private currentView?: AgyFlowView;
  private _focused = false;
  private disposed = false;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    if (this.currentView && isFocusable(this.currentView)) {
      this.currentView.focused = value;
    }
  }

  get capturesViewportInput(): boolean {
    return this.currentView?.capturesViewportInput === true;
  }

  constructor(
    private readonly tui: TUI,
    private readonly onDispose?: () => void
  ) {
    super();
  }

  /** Replace the active view in-place, disposing the previous view first. */
  setView(view: AgyFlowView): void {
    if (this.disposed) {
      view.dispose?.();
      return;
    }
    const previous = this.currentView;
    this.currentView = view;
    if (previous) {
      const disposePrev = previous.dispose?.bind(previous);
      if (isFocusable(previous)) {
        previous.focused = false;
      }
      disposePrev?.();
    }
    this.clear();
    this.addChild(view);
    if (isFocusable(view)) {
      view.focused = this._focused;
    }
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    this.currentView?.handleInput?.(data);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const active = this.currentView;
    this.currentView = undefined;
    if (active) {
      const disposeActive = active.dispose?.bind(active);
      if (isFocusable(active)) {
        active.focused = false;
      }
      disposeActive?.();
    }
    this.clear();
    this.onDispose?.();
  }
}

export interface AgyProgressDialogOptions {
  /** Keybinding hint label next to `esc`, defaults to `"to cancel"`. */
  cancelLabel?: string;
  /** Loader message shown after cancel/skip is pressed, defaults to `"Cancelling..."`. */
  cancellingMessage?: string;
}

/**
 * In-Pi bordered progress dialog for `install` and `update`.
 * Matches Pi's `BorderedLoader` look while showing live step updates.
 */
export class AgyProgressDialog extends Container implements Component {
  private readonly historyContainer: Container;
  private readonly loader: Loader;
  private readonly completed: string[] = [];
  private readonly cancellingMessage: string;
  private cancelling = false;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    title: string,
    initialMessage: string,
    private readonly onCancel: () => void,
    private readonly keybindings?: KeybindingsManager,
    private readonly onDispose?: () => void,
    options: AgyProgressDialogOptions = {}
  ) {
    super();
    this.cancellingMessage = options.cancellingMessage ?? "Cancelling...";
    const borderColor = (s: string) => theme.fg("border", s);
    this.addChild(new DynamicBorder(borderColor));
    this.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
    this.addChild(new Spacer(1));

    this.historyContainer = new Container();
    this.addChild(this.historyContainer);

    this.loader = new Loader(
      tui,
      (s) => theme.fg("accent", s),
      (s) => theme.fg("muted", s),
      initialMessage
    );
    this.addChild(this.loader);

    this.addChild(new Spacer(1));
    this.addChild(
      new Text(`(${keyHint("tui.select.cancel", options.cancelLabel ?? "to cancel")})`, 1, 0)
    );
    this.addChild(new DynamicBorder(borderColor));
  }

  setStep(message: string): void {
    if (this.cancelling || !message) return;
    this.loader.setMessage(message);
    this.tui.requestRender();
  }

  addCompleted(message: string): void {
    if (!message) return;
    if (this.completed[this.completed.length - 1] === message) return;
    this.completed.push(message);
    if (this.completed.length > MAX_PROGRESS_HISTORY) {
      this.completed.shift();
    }
    this.historyContainer.clear();
    for (const item of this.completed) {
      this.historyContainer.addChild(
        new Text(`${this.theme.fg("success", "✓")} ${this.theme.fg("muted", item)}`, 1, 0)
      );
    }
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    const kb = this.keybindings ?? getKeybindings();
    if (
      data === "\x03" ||
      kb.matches(data, "tui.select.cancel") ||
      kb.matches(data, "app.interrupt")
    ) {
      if (!this.cancelling) {
        this.cancelling = true;
        this.loader.setMessage(this.cancellingMessage);
        this.tui.requestRender();
        this.onCancel();
      }
    }
  }

  dispose(): void {
    this.loader.stop();
    this.onDispose?.();
  }
}

type LoginDialogMode = "starting" | "browser" | "manual" | "submitting" | "post-auth";

export interface AgyLoginDialogOptions {
  /** Completed steps from earlier in a guided setup flow (e.g. CLI install). */
  completedSteps?: string[];
}

/**
 * In-Pi OAuth login dialog for `agy login` / `agy login --no-browser`.
 * Modeled directly on Pi's native `LoginDialogComponent` (Codex login UX),
 * with clickable/copyable URL, waiting spinner, and native `Input` for manual
 * code paste when needed.
 */
export class AgyLoginDialog extends Container implements Component, Focusable {
  private readonly contentContainer: Container;
  private readonly input: Input;
  private readonly completedSteps: string[];
  private activeLoader?: Loader;
  private urlHintText?: Text;
  private validationHintText?: Text;
  private currentUrl?: string;
  private fallbackNote?: string;
  private mode: LoginDialogMode = "starting";
  private cancelling = false;
  private skippingPostAuth = false;
  private _focused = false;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly onSubmitCode: (code: string) => void,
    private readonly onCancel: () => void,
    private readonly keybindings?: KeybindingsManager,
    private readonly onDispose?: () => void,
    options: AgyLoginDialogOptions = {}
  ) {
    super();
    this.completedSteps = (options.completedSteps ?? []).filter((step) => step.trim().length > 0);
    const borderColor = (s: string) => theme.fg("border", s);
    this.addChild(new DynamicBorder(borderColor));
    this.addChild(new Text(theme.fg("accent", theme.bold("Login to Google Antigravity")), 1, 0));

    this.contentContainer = new Container();
    this.addChild(this.contentContainer);

    this.input = new Input({
      placeholder: "Paste authorization code or callback URL",
      placeholderStyle: (text) => theme.fg("dim", text),
    });
    this.input.onSubmit = () => {
      if (this.mode !== "manual" || this.cancelling) return;
      const value = this.input.getValue().trim();
      if (!value) {
        if (this.validationHintText) {
          this.validationHintText.setText(
            this.theme.fg("warning", "Paste the authorization code or full callback URL, then press Enter.")
          );
          this.tui.requestRender();
        }
        return;
      }
      this.showSubmitting();
      this.onSubmitCode(value);
    };
    this.input.onEscape = () => {
      this.triggerCancel();
    };

    this.addChild(new DynamicBorder(borderColor));
    this.showStarting();
  }

  private addCompletedSteps(extra?: string): boolean {
    const items: string[] = [];
    for (const step of this.completedSteps) {
      if (!items.includes(step)) items.push(step);
    }
    if (extra && !items.includes(extra)) items.push(extra);
    if (items.length === 0) return false;
    this.contentContainer.addChild(new Spacer(1));
    for (const item of items) {
      this.contentContainer.addChild(
        new Text(`${this.theme.fg("success", "✓")} ${this.theme.fg("muted", item)}`, 1, 0)
      );
    }
    return true;
  }

  private stopLoader(): void {
    this.activeLoader?.stop();
    this.activeLoader = undefined;
  }

  private createLoader(message: string): Loader {
    this.stopLoader();
    this.activeLoader = new Loader(
      this.tui,
      (s) => this.theme.fg("accent", s),
      (s) => this.theme.fg("muted", s),
      message
    );
    return this.activeLoader;
  }

  private addUrlSection(url: string): void {
    const safeUrl = replaceControlCharacters(url);
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(
      new Text(this.theme.fg("accent", hyperlink(safeUrl, safeUrl)), 1, 0)
    );
    const clickHint = process.platform === "darwin" ? "Cmd+click to open" : "Ctrl+click to open";
    this.urlHintText = new Text(
      `${this.theme.fg("dim", hyperlink(clickHint, safeUrl))} ${this.theme.fg("dim", "•")} ${keyHint("app.message.copy", "to copy")}`,
      1,
      0
    );
    this.contentContainer.addChild(this.urlHintText);
  }

  private showStarting(): void {
    this.mode = "starting";
    this.urlHintText = undefined;
    this.validationHintText = undefined;
    this.contentContainer.clear();
    if (!this.addCompletedSteps()) {
      this.contentContainer.addChild(new Spacer(1));
    }
    this.contentContainer.addChild(this.createLoader("Starting Antigravity sign-in..."));
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(new Text(`(${keyHint("tui.select.cancel", "to cancel")})`, 1, 0));
    this.tui.requestRender();
  }

  /** Show the sign-in URL while `agy login` waits for the browser callback. */
  showBrowserWaiting(url: string): void {
    if (this.cancelling || this.mode === "submitting" || this.mode === "post-auth") return;
    if (this.mode === "browser" && this.currentUrl === url) return;
    this.currentUrl = url;
    this.mode = "browser";
    this.validationHintText = undefined;
    this.contentContainer.clear();
    this.addCompletedSteps();
    this.addUrlSection(url);
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(
      new Text(
        this.theme.fg("warning", "A browser window should open. Complete sign-in to finish."),
        1,
        0
      )
    );
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(this.createLoader("Waiting for sign-in to complete..."));
    this.contentContainer.addChild(new Text(`(${keyHint("tui.select.cancel", "to cancel")})`, 1, 0));
    this.tui.requestRender();
  }

  /** Show the sign-in URL and native Pi `Input` to paste the authorization code / callback URL. */
  showManualPrompt(url?: string, note?: string): void {
    if (this.cancelling || this.mode === "submitting" || this.mode === "post-auth") return;
    const prevUrl = this.currentUrl;
    const prevNote = this.fallbackNote;
    if (url) this.currentUrl = url;
    if (note) this.fallbackNote = note;
    if (this.mode === "manual" && this.currentUrl === prevUrl && this.fallbackNote === prevNote) {
      return;
    }
    this.mode = "manual";
    this.stopLoader();
    this.contentContainer.clear();
    this.addCompletedSteps();
    if (this.currentUrl) {
      this.addUrlSection(this.currentUrl);
    } else {
      this.urlHintText = undefined;
    }
    if (this.fallbackNote) {
      this.contentContainer.addChild(new Spacer(1));
      this.contentContainer.addChild(new Text(this.theme.fg("dim", this.fallbackNote), 1, 0));
    }
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(
      new Text(this.theme.fg("text", "Paste the authorization code (or full callback URL):"), 1, 0)
    );
    this.input.setValue("");
    this.input.focused = this._focused;
    this.contentContainer.addChild(this.input);
    this.validationHintText = new Text(
      `(${keyHint("tui.select.cancel", "to cancel,")} ${keyHint("tui.select.confirm", "to submit")})`,
      1,
      0
    );
    this.contentContainer.addChild(this.validationHintText);
    this.tui.requestRender();
  }

  /** Transition to submitting state without echoing the sensitive authorization code. */
  showSubmitting(message = "Completing Antigravity sign-in..."): void {
    if (this.cancelling || this.mode === "post-auth") return;
    if (this.mode === "submitting") {
      this.activeLoader?.setMessage(message);
      this.tui.requestRender();
      return;
    }
    this.mode = "submitting";
    this.urlHintText = undefined;
    this.validationHintText = undefined;
    this.currentUrl = undefined;
    this.contentContainer.clear();
    if (!this.addCompletedSteps()) {
      this.contentContainer.addChild(new Spacer(1));
    }
    this.contentContainer.addChild(this.createLoader(message));
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(new Text(`(${keyHint("tui.select.cancel", "to cancel")})`, 1, 0));
    this.tui.requestRender();
  }

  /** Transition to a post-authentication setup step (e.g. model discovery) inside the login dialog. */
  showPostAuth(message: string, completedLabel = "Signed in to Antigravity"): void {
    if (this.cancelling) return;
    this.mode = "post-auth";
    this.skippingPostAuth = false;
    this.urlHintText = undefined;
    this.validationHintText = undefined;
    this.currentUrl = undefined;
    this.contentContainer.clear();
    if (!this.addCompletedSteps(completedLabel)) {
      this.contentContainer.addChild(new Spacer(1));
    }
    this.contentContainer.addChild(this.createLoader(message));
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(new Text(`(${keyHint("tui.select.cancel", "to skip")})`, 1, 0));
    this.tui.requestRender();
  }

  private async copyAuthUrl(): Promise<void> {
    if (!this.currentUrl || !this.urlHintText) return;
    const safeUrl = replaceControlCharacters(this.currentUrl);
    const clickHint = process.platform === "darwin" ? "Cmd+click to open" : "Ctrl+click to open";
    try {
      await copyToClipboard(this.currentUrl);
      if (this.urlHintText) {
        this.urlHintText.setText(
          `${this.theme.fg("dim", hyperlink(clickHint, safeUrl))} ${this.theme.fg("dim", "•")} ${this.theme.fg("success", "Copied URL to clipboard")}`
        );
        this.tui.requestRender();
      }
    } catch {
      if (this.urlHintText) {
        this.urlHintText.setText(
          `${this.theme.fg("dim", hyperlink(clickHint, safeUrl))} ${this.theme.fg("dim", "•")} ${this.theme.fg("error", "Could not copy URL")}`
        );
        this.tui.requestRender();
      }
    }
  }

  private triggerCancel(): void {
    if (this.mode === "post-auth") {
      if (this.skippingPostAuth) return;
      this.skippingPostAuth = true;
      this.activeLoader?.setMessage("Finishing sign-in...");
      this.tui.requestRender();
      this.onCancel();
      return;
    }
    if (this.cancelling) return;
    this.cancelling = true;
    this.contentContainer.clear();
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(this.createLoader("Cancelling sign-in..."));
    this.tui.requestRender();
    this.onCancel();
  }

  handleInput(data: string): void {
    const kb = this.keybindings ?? getKeybindings();
    if (
      data === "\x03" ||
      kb.matches(data, "tui.select.cancel") ||
      kb.matches(data, "app.interrupt")
    ) {
      this.triggerCancel();
      return;
    }
    if (this.currentUrl && kb.matches(data, "app.message.copy")) {
      void this.copyAuthUrl();
      return;
    }
    if (this.mode === "manual" && !this.cancelling) {
      this.input.handleInput(data);
      this.tui.requestRender();
    }
  }

  dispose(): void {
    this.stopLoader();
    this.onDispose?.();
  }
}

export interface AgyConfirmContent {
  title: string;
  /** Plain body used when falling back to `ctx.ui.confirm` outside TUI mode. */
  plainBody: string;
  /** Styled body used for `ExtensionSelectorComponent` description in TUI mode. */
  renderBody?: (theme: Theme) => string;
  blockedMessage?: string;
}

/**
 * Format the Antigravity CLI install consent prompt body with distinct styling
 * from the heading (`muted` prose, `text` target details, `mdLink` URLs).
 */
export function formatInstallPromptBody(
  installerUrl: string,
  targetHint: string,
  termsUrl: string,
  theme?: Theme
): string {
  if (!theme) {
    return (
      `Download and run Google's official installer (${installerUrl}) to install \`agy\` at ${targetHint}.\n\n` +
      `By downloading and installing the Antigravity CLI, you agree to the Google Antigravity Additional Terms of Service:\n${termsUrl}`
    );
  }
  const safeInstallerUrl = replaceControlCharacters(installerUrl);
  const safeTargetHint = replaceControlCharacters(targetHint);
  const safeTermsUrl = replaceControlCharacters(termsUrl);
  const link = (url: string) => theme.fg("mdLink", hyperlink(url, url));
  return (
    `${theme.fg("muted", "Download and run Google's official installer (")}` +
    `${link(safeInstallerUrl)}` +
    `${theme.fg("muted", ") to install ")}` +
    `${theme.fg("text", "`agy`")}` +
    `${theme.fg("muted", " at ")}` +
    `${theme.fg("text", safeTargetHint)}` +
    `${theme.fg("muted", ".")}\n\n` +
    `${theme.fg(
      "muted",
      "By downloading and installing the Antigravity CLI, you agree to the Google Antigravity Additional Terms of Service:"
    )}\n` +
    `${link(safeTermsUrl)}`
  );
}

/**
 * Create a native `ExtensionSelectorComponent` view that also treats `Ctrl+C`
 * / `app.interrupt` as cancellation, suitable for mounting inside `AgyFlowHost`.
 */
export function createAgySelectorView(
  tui: TUI,
  title: string,
  options: string[],
  onSelect: (choice: string) => void,
  onCancel: () => void,
  opts: {
    description?: string;
    keybindings?: KeybindingsManager;
  } = {}
): AgyFlowView {
  const selector = new ExtensionSelectorComponent(title, options, onSelect, onCancel, {
    tui,
    description: opts.description,
  });
  const baseHandleInput = selector.handleInput.bind(selector);
  selector.handleInput = (data: string) => {
    const kb = opts.keybindings ?? getKeybindings();
    if (data === "\x03" || kb.matches(data, "app.interrupt")) {
      onCancel();
      return;
    }
    baseHandleInput(data);
  };
  return selector;
}

/**
 * Create a single-line bordered text input view suitable for mounting inside `AgyFlowHost`.
 */
export function createAgyInputView(
  tui: TUI,
  theme: Theme,
  title: string,
  placeholder: string,
  onSubmit: (value: string) => string | undefined | void,
  onCancel: () => void,
  opts: {
    description?: string;
    keybindings?: KeybindingsManager;
  } = {}
): AgyFlowView & Focusable {
  const container = new Container();
  const borderColor = (s: string) => theme.fg("accent", s);
  container.addChild(new DynamicBorder(borderColor));
  container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
  if (opts.description) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(theme.fg("muted", opts.description), 1, 0));
  }
  container.addChild(new Spacer(1));

  const validationText = new Text("", 1, 0);
  const input = new Input({
    placeholder,
    placeholderStyle: (text) => theme.fg("dim", text),
  });
  input.focused = true;
  input.onSubmit = () => {
    const error = onSubmit(input.getValue());
    if (error) {
      validationText.setText(theme.fg("warning", error));
      tui.requestRender();
    }
  };
  input.onEscape = () => onCancel();
  container.addChild(input);
  container.addChild(validationText);
  container.addChild(new Spacer(1));
  container.addChild(new Text(`(${keyHint("tui.select.cancel", "to cancel")})`, 1, 0));
  container.addChild(new DynamicBorder(borderColor));

  let isFocused = true;
  return {
    get focused(): boolean {
      return isFocused;
    },
    set focused(value: boolean) {
      isFocused = value;
      input.focused = value;
    },
    render(width: number): readonly string[] {
      return container.render(width);
    },
    invalidate(): void {
      container.invalidate();
    },
    handleInput(data: string): void {
      const kb = opts.keybindings ?? getKeybindings();
      if (data === "\x03" || kb.matches(data, "app.interrupt")) {
        onCancel();
        return;
      }
      input.handleInput(data);
      tui.requestRender();
    },
  };
}

/**
 * Prompt Yes/No using `ExtensionSelectorComponent` with `description` in TUI
 * mode so the heading stays in title colour (`accent` + bold) while the body
 * renders in a distinct body colour; falls back to `ctx.ui.confirm` elsewhere.
 */
export async function confirmAgyPrompt(
  ctx: Pick<ExtensionContext, "hasUI" | "mode" | "ui">,
  content: AgyConfirmContent
): Promise<boolean> {
  if (!ctx.hasUI) return false;
  if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
    return ctx.ui.confirm(content.title, content.plainBody);
  }
  return ctx.ui.custom<boolean>(
    (tui, theme, keybindings, done) => {
      let settled = false;
      const finish = (confirmed: boolean) => {
        if (settled) return;
        settled = true;
        done(confirmed);
      };
      const description = content.renderBody
        ? content.renderBody(theme)
        : theme.fg("muted", content.plainBody);
      return createAgySelectorView(
        tui,
        content.title,
        ["Yes", "No"],
        (choice) => finish(choice === "Yes"),
        () => finish(false),
        { description, keybindings }
      );
    },
    { blocked: { kind: "permission", message: content.blockedMessage ?? content.title } }
  );
}
