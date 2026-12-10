import type { Model, Api } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  stripTerminalSequences,
  getKeybindings,
  Input,
  SettingsList,
  Text,
  wrapTextWithAnsi,
  type Component,
  type SelectItem,
  type SettingItem,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { FETCH_PROVIDER_LABELS } from "../../tools/web/fetch/types.js";
import { SEARCH_PROVIDER_LABELS } from "../../tools/web/types.js";
import { refreshProviderCatalogs } from "../../providers/refresh.js";
import { isFeedbackToolActive } from "../../tools/feedback/index.js";
import { isScoutActive } from "../../tools/scout/register.js";
import { isSubagentActive } from "../../tools/subagent/index.js";
import { isWebActive } from "../../tools/web/index.js";
import { DialogFrame, renderDialogActions } from "../dialog.js";
import { ModelPickerComponent } from "../model-picker.js";
import { formatThinkingOverride, getThinkingLevelOptions, SESSION_THINKING_LABEL, SESSION_THINKING_VALUE, THINKING_LEVELS } from "../thinking-levels.js";
import { EnhancedSettingsStore } from "./store.js";
import {
  TOOL_CACHE_SETTINGS,
  assessToolCacheWarning,
  describeToolCacheChange,
  describeToolCacheWarningReason,
  isToolCacheSetting,
  type ToolCacheSettingKey,
  type ToolCacheWarning,
} from "./tool-cache.js";
import {
  MODEL_SETTING_SESSION_LABEL,
  MODEL_SETTING_SESSION_VALUE,
  ORDER_SETTING_IDS,
  SETTING_DEFINITIONS,
  THINKING_SETTING_MODEL_KEYS,
  isModelSetting,
  isNumericSetting,
  isOrderSetting,
  isThinkingSetting,
  numericSettingHint,
  parseNumericSetting,
  parseOrderSetting,
  resolveOrderSetting,
  type EnhancedSettingKey,
  type EnhancedSettings,
  type OrderSettingKey,
  type SettingDefinition,
} from "./types.js";
import {
  formatThresholdPercent,
  parseThresholdPercentValue,
  thresholdValues,
} from "./compaction.js";
import { AGY_USAGE_PROVIDER_ID } from "../usage/antigravity.js";

type BooleanSettingKey = {
  [K in EnhancedSettingKey]: EnhancedSettings[K] extends boolean ? K : never;
}[EnhancedSettingKey];

const SUBAGENT_CHILD_KEYS = [
  "subagent.defaultMode",
  "subagent.maxTurns",
  "subagent.timeoutMs",
  "subagent.model",
  "subagent.thinkingLevel",
] as const satisfies readonly EnhancedSettingKey[];

type SubagentChildKey = (typeof SUBAGENT_CHILD_KEYS)[number];

const SUBAGENT_DORMANT_SUFFIX = " (Dormant: requires Subagent Tools to be enabled)";

const SCOUT_CHILD_KEYS = [
  "scout.interceptShell",
  "scout.respectGitIgnore",
  "scout.includeHidden",
] as const satisfies readonly EnhancedSettingKey[];

type ScoutChildKey = (typeof SCOUT_CHILD_KEYS)[number];

const SCOUT_DORMANT_SUFFIX = " (Dormant: requires Scout Search Tools to be enabled)";

const WEB_CHILD_KEYS = [
  "web.searchOrder",
  "web.fetchOrder",
] as const satisfies readonly EnhancedSettingKey[];

type WebChildKey = (typeof WEB_CHILD_KEYS)[number];

const WEB_DORMANT_SUFFIX = " (Dormant: requires Web Access Tools to be enabled)";

const ACCORDION_PARENT_KEYS = ["scout.enabled", "web.enabled", "subagent.enabled"] as const satisfies readonly EnhancedSettingKey[];

type AccordionParentKey = (typeof ACCORDION_PARENT_KEYS)[number];
type AccordionChildKey = ScoutChildKey | WebChildKey | SubagentChildKey;

const ACCORDION_CHILD_KEYS_BY_PARENT: Record<AccordionParentKey, readonly AccordionChildKey[]> = {
  "scout.enabled": SCOUT_CHILD_KEYS,
  "web.enabled": WEB_CHILD_KEYS,
  "subagent.enabled": SUBAGENT_CHILD_KEYS,
};

const ACCORDION_DORMANT_SUFFIX_BY_PARENT: Record<AccordionParentKey, string> = {
  "scout.enabled": SCOUT_DORMANT_SUFFIX,
  "web.enabled": WEB_DORMANT_SUFFIX,
  "subagent.enabled": SUBAGENT_DORMANT_SUFFIX,
};

function isAccordionParentKey(key: string | undefined): key is AccordionParentKey {
  return key !== undefined && (ACCORDION_PARENT_KEYS as readonly string[]).includes(key);
}

function isScoutChildKey(key: string | undefined): key is ScoutChildKey {
  return key !== undefined && (SCOUT_CHILD_KEYS as readonly string[]).includes(key);
}

function isSubagentChildKey(key: string | undefined): key is SubagentChildKey {
  return key !== undefined && (SUBAGENT_CHILD_KEYS as readonly string[]).includes(key);
}

function isWebChildKey(key: string | undefined): key is WebChildKey {
  return key !== undefined && (WEB_CHILD_KEYS as readonly string[]).includes(key);
}

function getAccordionParentKey(id: string | undefined): AccordionParentKey | undefined {
  if (id === undefined) return undefined;
  return (Object.entries(ACCORDION_CHILD_KEYS_BY_PARENT) as [AccordionParentKey, readonly AccordionChildKey[]][])
    .find(([, childKeys]) => (childKeys as readonly string[]).includes(id))?.[0];
}

interface CacheWarningState {
  settingKey: ToolCacheSettingKey;
  warning: ToolCacheWarning;
  enabled: boolean;
  selectedOption: number; // 0 = Keep current state, 1 = Apply change
}

/**
 * Interactive settings component for pi-enhanced.
 * Matches Pi's native `/settings` modal conventions:
 * - Content-sized native borders, lists, and inline submenus
 * - Built-in search input with real-time fuzzy filtering
 * - Native keyboard navigation (Tab, Left/Right cycling, Home/End, Esc)
 */
export class EnhancedSettingsComponent implements Component {
  readonly capturesViewportInput = true;
  private tui: TUI;
  private theme: any;
  private onDone: () => void;
  private ctx?: ExtensionCommandContext;
  private store: EnhancedSettingsStore;
  private settingsList: SettingsList;
  private items: SettingItem[];
  private allItems: SettingItem[] = [];
  private cacheWarning?: CacheWarningState;
  private frame: DialogFrame;
  private hasFocus = false;
  private modelMenu?: ModelPickerComponent;
  private accordionExpanded: Record<AccordionParentKey, boolean> = {
    "scout.enabled": false,
    "web.enabled": false,
    "subagent.enabled": false,
  };
  private numericInput?: Input;
  private orderEditor?: OrderEditorComponent;
  private bodyIdentity?: string;
  private listStart = 3;
  private readonly compactionDisabledByExternal: boolean;

  constructor(
    tui: TUI,
    theme: any,
    onDone: () => void,
    ctx?: ExtensionCommandContext,
    private readonly availableModels: readonly Model<Api>[] = [],
    private readonly keybindings?: KeybindingsManager
  ) {
    this.tui = tui;
    this.theme = theme;
    this.frame = new DialogFrame(tui, theme);
    this.onDone = onDone;
    this.ctx = ctx;
    this.store = EnhancedSettingsStore.getInstance();
    this.compactionDisabledByExternal = ctx?.model?.provider === AGY_USAGE_PROVIDER_ID;
    const scoutActive = isScoutActive();
    const feedbackActive = isFeedbackToolActive();
    const subagentActive = isSubagentActive();
    const webActive = isWebActive();
    const modelChoices: SelectItem[] = [
      {
        value: MODEL_SETTING_SESSION_LABEL,
        label: MODEL_SETTING_SESSION_LABEL,
        description: "Follow the model currently selected in the Pi session",
      },
      ...availableModels.map((model) => ({
        value: `${model.provider}/${model.id}`,
        label: `${model.provider}/${model.id}`,
        description: model.name,
      })).sort((a, b) => a.label.localeCompare(b.label)),
    ];

    // Build setting items mapped from definitions
    this.allItems = (
      Object.values(SETTING_DEFINITIONS) as SettingDefinition[]
    ).map((def) => {
      let currentRaw = this.store.get(def.key);

      // Reflect session-persisted tool states so settings view matches active session reality
      if (def.key === "feedback.askUser") {
        currentRaw = feedbackActive;
      } else if (def.key === "scout.enabled") {
        currentRaw = scoutActive;
      } else if (def.key === "subagent.enabled") {
        currentRaw = subagentActive;
      } else if (def.key === "web.enabled") {
        currentRaw = webActive;
      }

      let currentValue =
        typeof currentRaw === "boolean"
          ? currentRaw
            ? "enabled"
            : "disabled"
          : Array.isArray(currentRaw)
            ? currentRaw.join(" > ")
            : def.key === "compaction.thresholdPercent"
              ? formatThresholdPercent(
                  parseThresholdPercentValue(currentRaw) ??
                    SETTING_DEFINITIONS["compaction.thresholdPercent"].defaultValue
                )
              : String(currentRaw);

      let options = [...def.options];
      let description = def.description;
      let submenu: SettingItem["submenu"];
      // Order settings edit a permutation; dormant ones can't open the editor.
      const orderDormant = isOrderSetting(def.key) && !webActive;

      if (isModelSetting(def.key)) {
        options = [];
        currentValue = currentRaw === MODEL_SETTING_SESSION_VALUE
          ? MODEL_SETTING_SESSION_LABEL
          : String(currentRaw);
        const unavailableChoice = modelChoices.some((choice) => choice.value === currentValue)
          ? undefined
          : {
              value: currentValue,
              label: `${currentValue} (unavailable)`,
              description: "This saved model is not currently available",
            };
        if (unavailableChoice) currentValue = unavailableChoice.label;
        submenu = (currentValue, done) => {
          const unavailable = unavailableChoice?.label === currentValue ? unavailableChoice : undefined;
          const picker = new ModelPickerComponent(this.tui, this.theme,
            this.keybindings ?? { matches: (data, action) => getKeybindings().matches(data, action as any) }, {
              title: `Select ${def.label}`,
              choices: unavailable ? [...modelChoices, unavailable] : modelChoices,
              currentValue: unavailable?.value ?? currentValue,
              refresh: this.ctx ? refreshProviderCatalogs(this.ctx) : undefined,
              bordered: false,
            }, (value) => {
              picker.dispose();
              this.modelMenu = undefined;
              done(value === unavailable?.value ? undefined : value);
            });
          picker.focused = this.hasFocus;
          this.modelMenu = picker;
          return picker;
        };
      } else if (isThinkingSetting(def.key)) {
        ({ currentValue, values: options } = this.getThinkingItemState(def.key));
      } else if (def.key === "compaction.thresholdPercent") {
        if (this.compactionDisabledByExternal) {
          currentValue = "disabled";
          options = [];
          description =
            "Disabled while running on Antigravity: agy manages auto-compaction internally (use /compact or /antigravity detach).";
        } else {
          // 5% stepper: Left/Right cycles thresholdValues(), Enter does the same
          // via SettingsList. The component's arrow handler commits each step
          // immediately; store + native sync happen in handleSettingChange.
          options = thresholdValues();
        }
      } else if (isNumericSetting(def.key)) {
        const key = def.key;
        submenu = (currentValue, done) => {
          const title = new Text(this.theme.fg("accent", def.label), 0, 0);
          const hintText = numericSettingHint(key);
          const hint = new Text(this.theme.fg("dim", hintText), 0, 0);
          const actions = new Text(this.theme.fg("dim", "Enter save · Esc cancel"), 0, 0);
          const input = new Input({
            placeholder: currentValue,
            placeholderStyle: (text) => this.theme.fg("dim", text),
          });
          const finish = (value?: string) => {
            this.numericInput = undefined;
            done(value);
          };
          input.focused = this.hasFocus;
          this.numericInput = input;
          input.onSubmit = (raw) => {
            const value = parseNumericSetting(key, raw);
            if (value === undefined) {
              hint.setText(this.theme.fg("error", hintText));
            } else {
              finish(String(value));
            }
          };
          input.onEscape = () => finish();
          return {
            render: (width) => [
              ...title.render(width),
              ...input.render(width),
              ...hint.render(width),
              ...actions.render(width),
            ],
            handleInput: (data) => data === "\x03" ? finish() : input.handleInput(data),
            invalidate: () => {
              title.invalidate();
              input.invalidate();
              hint.invalidate();
              actions.invalidate();
            },
          };
        };
      } else if (isOrderSetting(def.key)) {
        const key = def.key;
        options = [];
        if (!orderDormant) {
          submenu = (currentValue, done) => {
            // Re-read the store so reopening the editor always shows the
            // latest order, even if the row was updated elsewhere.
            const live = this.store.get(key);
            const order = resolveOrderSetting(key, live);
            const editor = new OrderEditorComponent(this.tui, this.theme, {
              title: def.label,
              ids: order,
              labels: orderLabelsFor(key),
              onDone: (value) => {
                this.orderEditor = undefined;
                done(value);
              },
            });
            editor.focused = this.hasFocus;
            this.orderEditor = editor;
            return editor;
          };
        }
      } else if (isScoutChildKey(def.key) && !scoutActive) {
        description = def.description + SCOUT_DORMANT_SUFFIX;
      } else if (isSubagentChildKey(def.key) && !subagentActive) {
        description = def.description + SUBAGENT_DORMANT_SUFFIX;
      } else if (isWebChildKey(def.key) && !webActive) {
        description = def.description + WEB_DORMANT_SUFFIX;
      }

      return {
        id: def.key,
        label: isAccordionParentKey(def.key)
          ? `${def.label} ▸`
          : isScoutChildKey(def.key)
            ? `  ${def.label.replace(/^Scout /, "")}`
            : isWebChildKey(def.key)
              ? `  ${def.label.replace(/^Web /, "")}`
              : isSubagentChildKey(def.key)
                ? `  ${def.label}`
                : def.label,
        description,
        currentValue,
        values: options,
        ...(submenu ? { submenu } : {}),
      };
    });
    this.items = [...this.allItems];
    this.refreshVisibleItems();

    const maxVisible = this.maxVisibleRows();
    const listTheme = getSettingsListTheme();

    this.settingsList = new SettingsList(
      this.items,
      maxVisible,
      listTheme,
      (id: string, newValue: string) => {
        this.handleSettingChange(id, newValue);
      },
      () => {
        this.onDone();
      },
      { enableSearch: true } // Native search filter enabled
    );
  }

  public get focused(): boolean {
    return this.hasFocus;
  }

  public set focused(value: boolean) {
    this.hasFocus = value;
    const searchInput = (this.settingsList as any)?.searchInput as Input | undefined;
    if (searchInput) searchInput.focused = value;
    if (this.modelMenu) this.modelMenu.focused = value;
    if (this.numericInput) this.numericInput.focused = value;
    if (this.orderEditor) this.orderEditor.focused = value;
  }

  public invalidate(): void {
    this.settingsList.invalidate();
    (this.settingsList as any).searchInput?.invalidate();
  }

  public dispose(): void {
    this.modelMenu?.dispose();
  }

  public render(width: number): string[] {
    const innerWidth = Math.max(1, width - 2);
    if (this.cacheWarning) {
      const warning = this.cacheWarning;
      const content: string[] = [];
      const paragraph = (text: string, color: string) => {
        content.push(...wrapTextWithAnsi(this.theme.fg(color, text), innerWidth)
          .map((line) => `  ${line}`));
      };
      paragraph(describeToolCacheWarningReason(warning.warning), "warning");
      content.push("");
      paragraph(describeToolCacheChange(warning.settingKey, warning.enabled), "text");
      content.push("");
      paragraph("Cache misses may increase latency and token costs on subsequent requests.", "dim");
      const labels = warning.enabled
        ? ["Keep disabled (recommended)", "Proceed and enable anyway"]
        : ["Keep enabled (recommended)", "Proceed and disable anyway"];
      const actions = renderDialogActions(labels, warning.selectedOption, width);
      const actionFocusLine = warning.selectedOption;
      this.resetScrollForDetails(`warning:${warning.settingKey}:${warning.enabled}`);
      return this.frame.render(width, {
        title: "Prompt Cache Invalidation Warning",
        content,
        actions,
        actionFocusLine,
        hints: ["↑↓ toggle", "Enter confirm", "Esc cancel"],
      });
    }

    const border = new DynamicBorder().render(width);
    if (this.modelMenu) this.modelMenu.focused = this.hasFocus;
    else (this.settingsList as any).searchInput.focused = this.hasFocus;
    const listLines = this.settingsList.render(width).map((line) => {
      if (this.modelMenu) return line;
      const clean = stripTerminalSequences(line);
      if (!this.isScoutCurrentlyEnabled() && this.isScoutChildLine(clean)) {
        return this.theme.fg("dim", clean);
      }
      if (!this.isSubagentCurrentlyEnabled() && this.isSubagentChildLine(clean)) {
        return this.theme.fg("dim", clean);
      }
      if (!this.isWebCurrentlyEnabled() && this.isWebChildLine(clean)) {
        return this.theme.fg("dim", clean);
      }
      if (
        this.compactionDisabledByExternal &&
        clean.includes(SETTING_DEFINITIONS["compaction.thresholdPercent"].label)
      ) {
        return this.theme.fg("dim", clean);
      }
      return line;
    });
    // Keep native list, descriptions, search, and submenu rows intact. In
    // particular, do not move descriptions above the list or pad pages.
    const header = [...border,
      ...(!this.modelMenu ? [...new Text(this.theme.bold(this.theme.fg("accent", "Enhanced Settings")), 0, 0).render(width), ""] : [])];
    this.listStart = header.length;
    return [...header, ...listLines, ...border];
  }

  public handleInput(data: string): boolean {
    if (this.cacheWarning && this.frame.handleInput(data)) return true;
    // Intercept input during cache warning confirmation
    if (this.cacheWarning) {
      if (
        matchesKey(data, "escape") ||
        matchesKey(data, "esc") ||
        data === "\x1b" ||
        data === "\x03"
      ) {
        this.cacheWarning = undefined;
        this.tui.requestRender();
        return true;
      }

      if (
        matchesKey(data, "up") ||
        matchesKey(data, "down") ||
        matchesKey(data, "left") ||
        matchesKey(data, "right") ||
        data === "\t" ||
        data === "\x1b[Z" ||
        data === "j" ||
        data === "k"
      ) {
        this.cacheWarning.selectedOption = 1 - this.cacheWarning.selectedOption;
        this.tui.requestRender();
        return true;
      }

      if (matchesKey(data, "enter") || data === "\r" || data === "\n" || data === " ") {
        const { settingKey, enabled, selectedOption } = this.cacheWarning;
        this.cacheWarning = undefined;
        if (selectedOption === 1) {
          this.settingsList.updateValue(settingKey, enabled ? "enabled" : "disabled");
          this.applyBooleanSetting(settingKey, enabled);
        }
        this.tui.requestRender();
        return true;
      }

      return true;
    }

    const anyList = this.settingsList as any;
    if (anyList.submenuComponent) {
      this.settingsList.handleInput(data);
      this.tui.requestRender();
      return true;
    }
    const searchVal: string = anyList.searchInput?.getValue?.() ?? "";

    // Escape handling:
    // If search filter has text, clear search input first; if already empty, close dialog
    if (
      matchesKey(data, "escape") ||
      matchesKey(data, "esc") ||
      data === "\x1b"
    ) {
      if (searchVal.length > 0) {
        anyList.searchInput?.setValue?.("");
        anyList.applyFilter?.("");
        this.tui.requestRender();
        return true;
      }
      this.onDone();
      return true;
    }

    // Ctrl+C: Cancel / exit immediately
    if (data === "\x03") {
      this.onDone();
      return true;
    }

    const displayItems: SettingItem[] = anyList.getDisplayItems
      ? anyList.getDisplayItems()
      : this.items;

    // Tab: Advance selection down
    if (data === "\t" || data === "\x09") {
      if (displayItems.length > 0) {
        anyList.selectedIndex = (anyList.selectedIndex + 1) % displayItems.length;
        this.skipUnselectableItems("down");
        this.tui.requestRender();
        return true;
      }
    }

    // Shift+Tab: Advance selection up
    if (data === "\x1b[Z") {
      if (displayItems.length > 0) {
        anyList.selectedIndex =
          (anyList.selectedIndex - 1 + displayItems.length) % displayItems.length;
        this.skipUnselectableItems("up");
        this.tui.requestRender();
        return true;
      }
    }

    // Accordion first so parents' Left/Right expand/collapse instead of
    // toggling; only later arrows cycle values.
    if (data === "\x1b[D" || data === "\x1b[C") {
      const arrowItem = displayItems[anyList.selectedIndex];
      if (isAccordionParentKey(arrowItem?.id) && searchVal.length === 0) {
        this.setAccordionExpanded(arrowItem.id, data === "\x1b[C");
        this.tui.requestRender();
        return true;
      }
    }

    // Left Arrow (\x1b[D): Cycle value backward when not typing inside search query
    if (data === "\x1b[D" && searchVal.length === 0) {
      const currentItem = displayItems[anyList.selectedIndex];
      if (this.isAccordionChildId(currentItem?.id) && !this.isParentCurrentlyEnabled(getAccordionParentKey(currentItem.id)!)) {
        return true;
      }
      if (isAccordionParentKey(currentItem?.id)) return true;
      if (currentItem && currentItem.values && currentItem.values.length > 1) {
        const curIdx = currentItem.values.indexOf(currentItem.currentValue);
        const prevIdx =
          (curIdx - 1 + currentItem.values.length) % currentItem.values.length;
        const newVal = currentItem.values[prevIdx];
        currentItem.currentValue = newVal;
        this.handleSettingChange(currentItem.id, newVal);
        this.tui.requestRender();
        return true;
      }
    }

    // Right Arrow (\x1b[C): Cycle value forward when not typing inside search query
    if (data === "\x1b[C" && searchVal.length === 0) {
      const currentItem = displayItems[anyList.selectedIndex];
      if (this.isAccordionChildId(currentItem?.id) && !this.isParentCurrentlyEnabled(getAccordionParentKey(currentItem.id)!)) {
        return true;
      }
      if (isAccordionParentKey(currentItem?.id)) return true;
      if (currentItem && currentItem.values && currentItem.values.length > 1) {
        const curIdx = currentItem.values.indexOf(currentItem.currentValue);
        const nextIdx = (curIdx + 1) % currentItem.values.length;
        const newVal = currentItem.values[nextIdx];
        currentItem.currentValue = newVal;
        this.handleSettingChange(currentItem.id, newVal);
        this.tui.requestRender();
        return true;
      }
    }

    // Home (\x1b[H or \x1b[1~): Jump to first item (when search input is empty)
    if ((data === "\x1b[H" || data === "\x1b[1~") && searchVal.length === 0) {
      anyList.selectedIndex = 0;
      this.tui.requestRender();
      return true;
    }

    // End (\x1b[F or \x1b[4~): Jump to last item (when search input is empty)
    if ((data === "\x1b[F" || data === "\x1b[4~") && searchVal.length === 0) {
      anyList.selectedIndex = Math.max(0, displayItems.length - 1);
      this.tui.requestRender();
      return true;
    }

    const anyListNow = this.settingsList as any;
    const selectedId = anyListNow.getDisplayItems?.()?.[anyListNow.selectedIndex]?.id as string | undefined;
    if (this.isAccordionToggleArrow(data, selectedId, searchVal) && isAccordionParentKey(selectedId)) {
      this.setAccordionExpanded(selectedId, data === "\x1b[C");
      this.tui.requestRender();
      return true;
    }
    const dormantSelected =
      this.isAccordionChildId(selectedId) && !this.isParentCurrentlyEnabled(getAccordionParentKey(selectedId)!);

    // Delegate to native SettingsList (handles text typing, arrow navigation, Enter/Space)
    const isMovingUp = matchesKey(data, "up") || data === "k" || data === "\x1b[A";
    const isMovingDown = matchesKey(data, "down") || data === "j" || data === "\x1b[B";
    const childSnapshots = dormantSelected ? this.snapshotAccordionChildren() : undefined;

    this.settingsList.handleInput?.(data);
    if (childSnapshots) {
      this.restoreDormantAccordionChildren(childSnapshots);
      if (anyListNow.submenuComponent) {
        (anyListNow.submenuComponent as any).handleInput?.("\x1b");
      }
    }

    if (isMovingUp) {
      this.skipUnselectableItems("up");
    } else if (isMovingDown) {
      this.skipUnselectableItems("down");
    }

    this.tui.requestRender();
    return true;
  }

  public handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.cacheWarning) return this.frame.handleMouse(event);
    const offset = this.listStart;
    if (event.y < offset) return undefined;
    const adjustedEvent: TuiMouseEvent = { ...event, y: event.y - offset, height: Math.max(0, event.height - offset - 1) };
    const childSnapshots =
      !this.isParentCurrentlyEnabled("scout.enabled") ||
      !this.isParentCurrentlyEnabled("web.enabled") ||
      !this.isParentCurrentlyEnabled("subagent.enabled")
        ? this.snapshotAccordionChildren()
        : undefined;
    const result = this.settingsList.handleMouse?.(adjustedEvent);
    if (childSnapshots) this.restoreDormantAccordionChildren(childSnapshots);
    if (result) {
      const direction = event.type === "wheel" && (event.wheelDelta ?? 0) < 0 ? "up" : "down";
      this.skipUnselectableItems(direction);
      this.tui.requestRender();
      return result;
    }
    return undefined;
  }

  private maxVisibleRows(): number {
    return 10;
  }

  private resetScrollForDetails(identity: string): void {
    if (identity !== this.bodyIdentity) {
      this.bodyIdentity = identity;
      this.frame.resetScroll();
    }
  }

  private isScoutCurrentlyEnabled(): boolean {
    return this.getAccordionParentEnabledValue("scout.enabled");
  }

  private isWebCurrentlyEnabled(): boolean {
    return this.getAccordionParentEnabledValue("web.enabled");
  }

  private isParentCurrentlyEnabled(parentKey: AccordionParentKey): boolean {
    return this.getAccordionParentEnabledValue(parentKey);
  }

  private isSubagentCurrentlyEnabled(): boolean {
    return this.getSubagentEnabledValue();
  }

  private isWebChildId(id: string | undefined): id is WebChildKey {
    return isWebChildKey(id);
  }

  private isSubagentChildId(id: string | undefined): id is SubagentChildKey {
    return isSubagentChildKey(id);
  }

  private isScoutChildId(id: string | undefined): id is ScoutChildKey {
    return isScoutChildKey(id);
  }

  private isAccordionChildId(id: string | undefined): id is AccordionChildKey {
    return getAccordionParentKey(id) !== undefined;
  }

  private refreshVisibleItems(): void {
    const visible = this.allItems.filter((item) => {
      const parent = getAccordionParentKey(item.id);
      return !parent || this.accordionExpanded[parent];
    });
    const settingsList = this.settingsList as any;
    if (settingsList) {
      settingsList.items = visible;
      const query = settingsList.searchInput?.getValue?.() ?? "";
      if (settingsList.searchEnabled) {
        settingsList.filteredItems = query ? settingsList.filteredItems.filter((item: SettingItem) => visible.includes(item)) : visible;
      } else {
        settingsList.filteredItems = visible;
      }
    }
    this.items = visible;
  }

  private setAccordionExpanded(parentKey: AccordionParentKey, expanded: boolean): void {
    if (this.accordionExpanded[parentKey] === expanded) return;
    this.accordionExpanded[parentKey] = expanded;
    const parentItem = this.allItems.find((item) => item.id === parentKey);
    if (parentItem) {
      const definition = SETTING_DEFINITIONS[parentKey];
      const baseLabel = definition.label;
      parentItem.label = `${baseLabel} ${expanded ? "▾" : "▸"}`;
      parentItem.currentValue = parentItem.currentValue.startsWith("enabled") ? "enabled" : "disabled";
      parentItem.description = expanded
        ? `${definition.description} (expanded: use Left/Right to expand or collapse)`
        : definition.description;
    }
    this.refreshVisibleItems();
    this.settingsList.invalidate();
    this.tui.requestRender();
  }

  private isAccordionToggleArrow(data: string, id: string | undefined, searchValue: string): boolean {
    return isAccordionParentKey(id) && searchValue.length === 0 && (data === "\x1b[D" || data === "\x1b[C");
  }

  private getAccordionParentEnabledValue(parentKey: AccordionParentKey): boolean {
    const parentItem = this.allItems.find((i) => i.id === parentKey);
    if (parentItem) return parentItem.currentValue.startsWith("enabled");
    if (parentKey === "scout.enabled") return isScoutActive();
    if (parentKey === "web.enabled") return isWebActive();
    return isSubagentActive();
  }

  private getSubagentEnabledValue(): boolean {
    return this.getAccordionParentEnabledValue("subagent.enabled");
  }

  /**
   * SettingsList cycles/submenus before our guard runs. Revert dormant
   * accordion children so clicks/Enter cannot even preview a change.
   */
  private restoreDormantAccordionChildren(snapshots?: Map<string, string>): boolean {
    let restored = false;
    for (const item of this.allItems) {
      if (!this.isAccordionChildId(item.id)) continue;
      if (snapshots?.has(item.id)) {
        const saved = snapshots.get(item.id)!;
        if (item.currentValue !== saved) {
          item.currentValue = saved;
          restored = true;
        }
      }
    }
    if (restored) this.settingsList.invalidate();
    return restored;
  }

  private snapshotAccordionChildren(): Map<string, string> {
    return new Map(this.allItems.filter((i) => this.isAccordionChildId(i.id)).map((i) => [i.id, i.currentValue]));
  }

  private isAccordionChildLine(cleanLine: string): boolean {
    return (Object.values(ACCORDION_CHILD_KEYS_BY_PARENT).flat() as AccordionChildKey[])
      .some((key) => cleanLine.includes(SETTING_DEFINITIONS[key].label));
  }

  private isSubagentChildLine(cleanLine: string): boolean {
    return SUBAGENT_CHILD_KEYS.some((key) => cleanLine.includes(SETTING_DEFINITIONS[key].label));
  }

  private isScoutChildLine(cleanLine: string): boolean {
    return SCOUT_CHILD_KEYS.some((key) => cleanLine.includes(SETTING_DEFINITIONS[key].label) || cleanLine.includes(SETTING_DEFINITIONS[key].label.replace(/^Scout /, "")));
  }

  private isWebChildLine(cleanLine: string): boolean {
    return WEB_CHILD_KEYS.some((key) => cleanLine.includes(SETTING_DEFINITIONS[key].label) || cleanLine.includes(SETTING_DEFINITIONS[key].label.replace(/^Web /, "")));
  }

  /**
   * Automatically jumps past unselectable/locked items (such as scout.interceptShell when scout is disabled,
   * or subagent child settings when subagent is disabled).
   */
  private skipUnselectableItems(direction: "down" | "up"): void {
    const anyList = this.settingsList as any;
    const displayItems: SettingItem[] = anyList.getDisplayItems
      ? anyList.getDisplayItems()
      : this.items;

    if (!displayItems || displayItems.length === 0) return;

    const currentItem = displayItems[anyList.selectedIndex];
    const parentKey = getAccordionParentKey(currentItem?.id);
    const isDormant = parentKey !== undefined && !this.isParentCurrentlyEnabled(parentKey);

    if (isDormant) {
      if (direction === "down") {
        anyList.selectedIndex = (anyList.selectedIndex + 1) % displayItems.length;
      } else {
        anyList.selectedIndex =
          (anyList.selectedIndex - 1 + displayItems.length) % displayItems.length;
      }
    }
  }

  private handleSettingChange(id: string, newValue: string): void {
    const key = id as EnhancedSettingKey;
    const normalizedValue = newValue;

    // Guard: accordion child settings cannot be changed while their parent is disabled
    const parentKey = getAccordionParentKey(key);
    if (parentKey !== undefined && !this.isParentCurrentlyEnabled(parentKey)) {
      return;
    }

    const enabled = normalizedValue === "enabled";
    if (isToolCacheSetting(key) && TOOL_CACHE_SETTINGS[key].isActive() !== enabled) {
      const warning = assessToolCacheWarning(this.getContextTokens(), this.ctx?.model);
      if (warning) {
        // SettingsList previews the new value before calling us. Keep the old value until confirmed.
        this.settingsList.updateValue(key, enabled ? "disabled" : "enabled");
        this.cacheWarning = { settingKey: key, warning, enabled, selectedOption: 0 };
        this.tui.requestRender();
        return;
      }
    }

    if (key === "scout.enabled" || key === "web.enabled" || key === "subagent.enabled") {
      const parentItem = this.allItems.find((item) => item.id === key)!;
      parentItem.currentValue = enabled ? "enabled" : "disabled";
      this.applyBooleanSetting(key, enabled);
      return;
    }

    if (isModelSetting(key)) {
      this.store.set(key, newValue === MODEL_SETTING_SESSION_LABEL ? MODEL_SETTING_SESSION_VALUE : newValue);
      for (const item of this.allItems) {
        const id = item.id as EnhancedSettingKey;
        if (isThinkingSetting(id) && THINKING_SETTING_MODEL_KEYS[id] === key) {
          Object.assign(item, this.getThinkingItemState(id));
        }
      }
    } else if (isThinkingSetting(key)) {
      const value = newValue === SESSION_THINKING_LABEL ? SESSION_THINKING_VALUE : THINKING_LEVELS.find((level) => level === newValue);
      if (value) this.store.set(key, value);
    } else if (key === "compaction.thresholdPercent") {
      if (this.compactionDisabledByExternal) return;
      const value = parseThresholdPercentValue(newValue);
      if (value !== undefined) {
        // "default" removes the native override and disables the in-session
        // guard; a percent converges Pi's settings in the background.
        this.store.set(key, value);
        const item = this.allItems.find((i) => i.id === key);
        if (item) item.currentValue = formatThresholdPercent(value);
        this.syncNativeCompactionThreshold(value);
      }
    } else if (isNumericSetting(key)) {
      const value = parseNumericSetting(key, newValue);
      if (value !== undefined) this.store.set(key, value);
    } else if (isOrderSetting(key)) {
      const value = parseOrderSetting(key, newValue);
      if (value !== undefined) {
        // SettingsList already updated the row's display string; persist the parsed order.
        this.store.set(key, value as any);
        const item = this.allItems.find((i) => i.id === key);
        if (item) item.currentValue = value.join(" > ");
      }
    } else if (key === "subagent.defaultMode" || key === "usage.contextFormat") {
      this.store.set(key, newValue as any);
    } else {
      this.applyBooleanSetting(key, enabled);
    }
  }

  private getThinkingItemState(key: keyof typeof THINKING_SETTING_MODEL_KEYS) {
    const modelRef = this.store.get(THINKING_SETTING_MODEL_KEYS[key]);
    const { model, levels } = getThinkingLevelOptions(this.availableModels, modelRef === MODEL_SETTING_SESSION_VALUE ? undefined : modelRef);
    const saved = this.store.get(key);
    return {
      currentValue: saved === SESSION_THINKING_VALUE ? SESSION_THINKING_LABEL : formatThinkingOverride(saved, model),
      values: [SESSION_THINKING_LABEL, ...levels],
    };
  }

  private applyBooleanSetting(key: BooleanSettingKey, enabled: boolean): void {
    // A resumed session can have a different active tool state from the saved default.
    this.store.set(key, enabled, {
      notifyIfUnchanged: isToolCacheSetting(key) && TOOL_CACHE_SETTINGS[key].isActive() !== enabled,
    });
    if (key === "scout.enabled") {
      this.syncAccordionParent("scout.enabled");
    } else if (key === "web.enabled") {
      this.syncAccordionParent("web.enabled");
    } else if (key === "subagent.enabled") {
      this.syncSubagentChildItems();
    }
  }

  private syncAccordionParent(parentKey: AccordionParentKey): void {
    const parentItem = this.allItems.find((item) => item.id === parentKey);
    if (parentItem) {
      parentItem.currentValue = parentItem.currentValue.startsWith("enabled") ? "enabled" : "disabled";
      parentItem.description = this.accordionExpanded[parentKey]
        ? `${SETTING_DEFINITIONS[parentKey].description} (expanded: use Left/Right to expand or collapse)`
        : SETTING_DEFINITIONS[parentKey].description;
    }
    this.refreshVisibleItems();
    this.settingsList.invalidate();
    this.tui.requestRender();
  }

  private syncSubagentChildItems(): void {
    const parentItem = this.allItems.find((item) => item.id === "subagent.enabled");
    if (parentItem) {
      parentItem.currentValue = parentItem.currentValue.startsWith("enabled") ? "enabled" : "disabled";
      parentItem.description = this.accordionExpanded["subagent.enabled"]
        ? `${SETTING_DEFINITIONS["subagent.enabled"].description} (expanded: use Left/Right to expand or collapse)`
        : SETTING_DEFINITIONS["subagent.enabled"].description;
    }
    this.refreshVisibleItems();
    this.settingsList.invalidate();
    this.tui.requestRender();
  }

  private syncScoutInterceptorItem(scoutEnabled: boolean): void {
    this.syncAccordionParent("scout.enabled");
    void scoutEnabled;
  }

  /**
   * Converges Pi's native compaction state for the active model's window.
   * A percent writes `compaction.reserveTokens`; `"default"` removes it so
   * Pi's native limit resumes. Never blocks the settings UI: the in-session
   * guard applies the change immediately; the file takes effect next session.
   */
  private syncNativeCompactionThreshold(
    threshold: import("./types.js").CompactionThreshold
  ): void {
    const contextWindow =
      this.ctx?.model?.contextWindow ?? this.ctx?.getContextUsage?.()?.contextWindow;
    if (!(contextWindow && contextWindow > 0)) return;
    void import("../threshold.js")
      .then(({ syncCompactionThresholdForWindow }) =>
        syncCompactionThresholdForWindow(threshold, contextWindow)
      )
      .catch(() => {
        // Background sync must never surface as a settings error.
      });
  }

  private getContextTokens(): number {
    if (!this.ctx) return 0;
    try {
      const usage = this.ctx.getContextUsage?.();
      if (typeof usage?.tokens === "number" && usage.tokens > 0) {
        return usage.tokens;
      }
      const branch = this.ctx.sessionManager?.getBranch?.() || [];
      let chars = 0;
      for (const entry of branch) {
        if ((entry as any).content) {
          chars += String((entry as any).content).length;
        }
      }
      return Math.round(chars / 4);
    } catch {
      return 0;
    }
  }
}

interface OrderEditorOptions {
  title: string;
  ids: string[];
  labels: Record<string, string>;
  onDone: (value: string | undefined) => void;
}

/** Label lookup shared by the order rows and their reorder editor. */
function orderLabelsFor(key: OrderSettingKey): Record<string, string> {
  return key === "web.searchOrder" ? SEARCH_PROVIDER_LABELS : FETCH_PROVIDER_LABELS;
}

/**
 * Inline submenu for reordering a provider fallback list.
 * Arrow keys move the cursor, Space picks up the highlighted provider,
 * arrows move it, Enter places it and Enter again saves the new
 * permutation. Esc cancels. No enable/disable toggles: availability still
 * decides whether a provider is actually tried.
 */
class OrderEditorComponent implements Component {
  readonly capturesViewportInput = true;
  focused = false;
  private ids: string[];
  private selectedIndex = 0;
  private moveMode = false;
  private readonly title: string;
  private readonly labels: Record<string, string>;
  private readonly onDone: (value: string | undefined) => void;
  private readonly tui: TUI;
  private readonly theme: any;

  constructor(tui: TUI, theme: any, options: OrderEditorOptions) {
    this.tui = tui;
    this.theme = theme;
    this.title = options.title;
    this.labels = options.labels;
    this.onDone = options.onDone;
    this.ids = [...options.ids];
  }

  private labelFor(id: string): string {
    return this.labels[id] ?? id;
  }

  private swapWith(index: number, other: number): void {
    if (other < 0 || other >= this.ids.length) return;
    const tmp = this.ids[index]!;
    this.ids[index] = this.ids[other]!;
    this.ids[other] = tmp;
    this.selectedIndex = other;
  }

  render(width: number): string[] {
    const lines: string[] = [];
    lines.push(...new Text(this.theme.bold(this.theme.fg("accent", this.title)), 0, 0).render(width));
    lines.push("");
    const cursor = getSettingsListTheme().cursor;
    this.ids.forEach((id, i) => {
      const selected = i === this.selectedIndex;
      const prefix = selected ? cursor : "  ";
      const label = selected && this.moveMode
        ? this.theme.bold(this.labelFor(id))
        : this.labelFor(id);
      lines.push(`${prefix}${label}`);
    });
    lines.push("");
    lines.push(...new Text(
      this.theme.fg("dim", this.moveMode ? "↑↓ move provider · Enter place · Esc cancel" : "↑↓ select · Space move · Enter save · Esc cancel"),
      0,
      0,
    ).render(width));
    return lines;
  }

  handleInput(data: string): void {
    const isUp = matchesKey(data, "up") || data === "k" || data === "\x1b[A";
    const isDown = matchesKey(data, "down") || data === "j" || data === "\x1b[B";
    const isEnter = matchesKey(data, "enter") || data === "\r" || data === "\n";
    const isEsc = matchesKey(data, "escape") || matchesKey(data, "esc") || data === "\x1b" || data === "\x03";

    if (isEsc) {
      this.onDone(undefined);
      return;
    }

    if (isEnter) {
      if (this.moveMode) {
        // Place: keep the new position, back to plain selection.
        this.moveMode = false;
      } else {
        this.onDone(this.ids.join(" > "));
        return;
      }
    } else if (data === " " && !this.moveMode) {
      // Pick up the highlighted provider for moving.
      this.moveMode = true;
    } else if (isUp || isDown) {
      const delta = isUp ? -1 : 1;
      if (this.moveMode) {
        this.swapWith(this.selectedIndex, this.selectedIndex + delta);
      } else {
        this.selectedIndex = Math.max(0, Math.min(this.ids.length - 1, this.selectedIndex + delta));
      }
    }
    this.tui.requestRender();
  }

  invalidate(): void {
    // Plain text lines; nothing cached.
  }
}
