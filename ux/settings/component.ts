import type { Model, Api } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  getKeybindings,
  Input,
  SettingsList,
  Text,
  wrapTextWithAnsi,
  type Component,
  type SelectItem,
  type SettingItem,
  type SettingsListTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { FETCH_PROVIDER_LABELS } from "../../tools/web/fetch/types.ts";
import { SEARCH_PROVIDER_LABELS } from "../../tools/web/types.ts";
import { refreshProviderCatalogs } from "../../providers/refresh.ts";
import { isFeedbackToolActive } from "../../tools/feedback/index.ts";
import { isSubagentActive } from "../../tools/subagent/index.ts";
import { isWebActive } from "../../tools/web/index.ts";
import { DialogFrame, renderDialogActions } from "../dialog.ts";
import { ModelPickerComponent } from "../model-picker.ts";
import { formatThinkingOverride, getThinkingLevelOptions, SESSION_THINKING_LABEL, SESSION_THINKING_VALUE, THINKING_LEVELS } from "../thinking-levels.ts";
import { EnhancedSettingsStore } from "./store.ts";
import {
  TOOL_CACHE_SETTINGS,
  assessToolCacheWarning,
  describeToolCacheChange,
  describeToolCacheWarningReason,
  isToolCacheSetting,
  type ToolCacheSettingKey,
  type ToolCacheWarning,
} from "./tool-cache.ts";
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
} from "./types.ts";
import {
  formatThresholdPercent,
  parseThresholdPercentValue,
  thresholdValues,
} from "./compaction.ts";
import {
  getExternalDisabledSetting,
  isAntigravityProvider,
  isEffectiveSubagentAntigravity,
  supportsAntigravityModelSetting,
  type ExternalDisabledSetting,
} from "./antigravity.ts";

type BooleanSettingKey = {
  [K in EnhancedSettingKey]: EnhancedSettings[K] extends boolean ? K : never;
}[EnhancedSettingKey];

const SCOUT_CHILD_KEYS = [
  "scout.respectGitIgnore",
  "scout.includeHidden",
] as const satisfies readonly EnhancedSettingKey[];

type ScoutChildKey = (typeof SCOUT_CHILD_KEYS)[number];

const SCOUT_DORMANT_SUFFIX = " (Dormant: takes effect when Scout Shell Interceptor is enabled)";

const SUBAGENT_CHILD_KEYS = [
  "subagent.defaultMode",
  "subagent.maxTurns",
  "subagent.timeoutMs",
  "subagent.model",
  "subagent.thinkingLevel",
] as const satisfies readonly EnhancedSettingKey[];

type SubagentChildKey = (typeof SUBAGENT_CHILD_KEYS)[number];

const SUBAGENT_DORMANT_SUFFIX = " (Dormant: takes effect when Subagent Tools is enabled)";

const WEB_CHILD_KEYS = [
  "web.searchOrder",
  "web.fetchOrder",
] as const satisfies readonly EnhancedSettingKey[];

type WebChildKey = (typeof WEB_CHILD_KEYS)[number];

const WEB_DORMANT_SUFFIX = " (Dormant: takes effect when Web Access Tools is enabled)";

const ACCORDION_PARENT_KEYS = [
  "scout.interceptShell",
  "web.enabled",
  "subagent.enabled",
] as const satisfies readonly EnhancedSettingKey[];

type AccordionParentKey = (typeof ACCORDION_PARENT_KEYS)[number];
type AccordionChildKey = ScoutChildKey | WebChildKey | SubagentChildKey;

const ACCORDION_CHILD_KEYS_BY_PARENT: Record<AccordionParentKey, readonly AccordionChildKey[]> = {
  "scout.interceptShell": SCOUT_CHILD_KEYS,
  "web.enabled": WEB_CHILD_KEYS,
  "subagent.enabled": SUBAGENT_CHILD_KEYS,
};

const ACCORDION_DORMANT_SUFFIX_BY_PARENT: Record<AccordionParentKey, string> = {
  "scout.interceptShell": SCOUT_DORMANT_SUFFIX,
  "web.enabled": WEB_DORMANT_SUFFIX,
  "subagent.enabled": SUBAGENT_DORMANT_SUFFIX,
};

function isAccordionParentKey(key: string | undefined): key is AccordionParentKey {
  return key !== undefined && (ACCORDION_PARENT_KEYS as readonly string[]).includes(key);
}

function getAccordionParentKey(id: string | undefined): AccordionParentKey | undefined {
  if (id === undefined) return undefined;
  return (Object.entries(ACCORDION_CHILD_KEYS_BY_PARENT) as [AccordionParentKey, readonly AccordionChildKey[]][])
    .find(([, childKeys]) => (childKeys as readonly string[]).includes(id))?.[0];
}

function getNestedChildLabel(key: AccordionChildKey): string {
  const baseLabel = SETTING_DEFINITIONS[key].label;
  return `  ${baseLabel.replace(/^(Scout|Web|Subagent) /, "")}`;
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
  private listTheme: SettingsListTheme;
  private items: SettingItem[];
  private allItems: SettingItem[] = [];
  private cacheWarning?: CacheWarningState;
  private frame: DialogFrame;
  private hasFocus = false;
  private modelMenu?: ModelPickerComponent;
  private accordionExpanded: Record<AccordionParentKey, boolean> = {
    "scout.interceptShell": false,
    "web.enabled": false,
    "subagent.enabled": false,
  };
  private isSearching = false;
  private mouseChevronPressId?: AccordionParentKey;
  private numericInput?: Input;
  private orderEditor?: OrderEditorComponent;
  private bodyIdentity?: string;
  private listStart = 3;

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
    const feedbackActive = isFeedbackToolActive();
    const subagentActive = isSubagentActive();
    const webActive = isWebActive();
    const buildModelChoices = (allowAntigravity: boolean): SelectItem[] => [
      {
        value: MODEL_SETTING_SESSION_LABEL,
        label: MODEL_SETTING_SESSION_LABEL,
        description: "Follow the model currently selected in the Pi session",
      },
      ...availableModels
        .filter((model) => allowAntigravity || !isAntigravityProvider(model.provider))
        .map((model) => ({
          value: `${model.provider}/${model.id}`,
          label: `${model.provider}/${model.id}`,
          description: model.name,
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ];
    const allModelChoices = buildModelChoices(true);
    const piOnlyModelChoices = buildModelChoices(false);

    // Build setting items mapped from definitions
    this.allItems = (
      Object.values(SETTING_DEFINITIONS) as SettingDefinition[]
    ).map((def) => {
      let currentRaw = this.store.get(def.key);

      // Reflect session-persisted tool states so settings view matches active session reality
      if (def.key === "feedback.askUser") {
        currentRaw = feedbackActive;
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
      let description = this.getSettingDescription(def.key);
      let submenu: SettingItem["submenu"];
      const externalDisabled = this.getExternalDisabled(def.key);

      if (externalDisabled) {
        currentValue = "disabled";
        options = [];
        description = externalDisabled.description;
      } else if (isModelSetting(def.key)) {
        const modelChoices = supportsAntigravityModelSetting(def.key) ? allModelChoices : piOnlyModelChoices;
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
        // 5% stepper: Left/Right cycles thresholdValues(), Enter does the same
        // via SettingsList. The component's arrow handler commits each step
        // immediately; store + native sync happen in handleSettingChange.
        options = thresholdValues();
      } else if (isNumericSetting(def.key)) {
        submenu = this.createNumericSubmenu(def, def.key);
      } else if (isOrderSetting(def.key)) {
        const key = def.key;
        options = [];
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

      return {
        id: def.key,
        label: def.label,
        description,
        currentValue,
        values: options,
        ...(submenu ? { submenu } : {}),
      };
    });
    this.items = [...this.allItems];
    this.syncAccordionItemPresentation();
    this.refreshVisibleItems();

    const maxVisible = this.maxVisibleRows();
    this.listTheme = getSettingsListTheme();

    this.settingsList = new SettingsList(
      this.items,
      maxVisible,
      this.listTheme,
      (id: string, newValue: string) => {
        this.handleSettingChange(id, newValue);
      },
      () => {
        this.onDone();
      },
      { enableSearch: true } // Native search filter enabled
    );
    (this.settingsList as any).applyFilter = (query: string) => {
      this.applySearchFilter(query);
    };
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
    const anyList = this.settingsList as any;
    const isSubmenuOpen = Boolean(anyList.submenuComponent);
    if (this.modelMenu) this.modelMenu.focused = this.hasFocus;
    else anyList.searchInput.focused = this.hasFocus;
    const listLines = [...this.settingsList.render(width)];
    if (!isSubmenuOpen) {
      const displayItems: SettingItem[] = anyList.getDisplayItems ? anyList.getDisplayItems() : this.items;
      if (displayItems.length > 0) {
        const rowOffset = anyList.searchEnabled ? 2 : 0;
        const { startIndex, endIndex } = anyList.getVisibleRange(displayItems);
        const cursorText = stripTerminalSequences(this.listTheme.cursor);
        for (let i = startIndex; i < endIndex; i++) {
          const item = displayItems[i];
          if (!item) continue;
          const parentKey = getAccordionParentKey(item.id);
          const isDimmed =
            (parentKey !== undefined && !this.isParentCurrentlyEnabled(parentKey)) ||
            this.isDisabledByExternal(item.id);
          if (!isDimmed) continue;
          const lineIdx = rowOffset + (i - startIndex);
          const rawLine = listLines[lineIdx];
          if (rawLine === undefined) continue;
          const clean = stripTerminalSequences(rawLine);
          if (i === anyList.selectedIndex && cursorText.length > 0 && clean.startsWith(cursorText)) {
            listLines[lineIdx] = this.listTheme.cursor + this.theme.fg("dim", clean.slice(cursorText.length));
          } else {
            listLines[lineIdx] = this.theme.fg("dim", clean);
          }
        }
        const selectedItem = displayItems[anyList.selectedIndex];
        if (!this.isSearching && isAccordionParentKey(selectedItem?.id) && listLines.length > 0) {
          const expanded = this.accordionExpanded[selectedItem.id];
          const disabled = this.isDisabledByExternal(selectedItem.id);
          const hint = disabled
            ? expanded
              ? "  Type to search · ← collapse · Esc cancel"
              : "  Type to search · → expand · Esc cancel"
            : expanded
              ? "  Type to search · Enter/Space toggle · ← collapse · Esc cancel"
              : "  Type to search · Enter/Space toggle · → expand · Esc cancel";
          listLines[listLines.length - 1] = truncateToWidth(this.listTheme.hint(hint), width);
        }
      }
    }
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
        this.tui.requestRender();
        return true;
      }
    }

    // Shift+Tab: Advance selection up
    if (data === "\x1b[Z") {
      if (displayItems.length > 0) {
        anyList.selectedIndex =
          (anyList.selectedIndex - 1 + displayItems.length) % displayItems.length;
        this.tui.requestRender();
        return true;
      }
    }

    // Left/Right Arrows when not typing inside search query:
    // - Accordion parents expand (Right) / collapse (Left)
    // - Multi-value rows cycle values
    const isLeft = matchesKey(data, "left") || data === "\x1b[D";
    const isRight = matchesKey(data, "right") || data === "\x1b[C";
    if ((isLeft || isRight) && searchVal.length === 0) {
      const currentItem = displayItems[anyList.selectedIndex];
      if (isAccordionParentKey(currentItem?.id)) {
        this.setAccordionExpanded(currentItem.id, isRight);
        return true;
      }
      if (currentItem && currentItem.values && currentItem.values.length > 1) {
        const curIdx = currentItem.values.indexOf(currentItem.currentValue);
        const nextIdx = isLeft
          ? (curIdx - 1 + currentItem.values.length) % currentItem.values.length
          : (curIdx + 1) % currentItem.values.length;
        const newVal = currentItem.values[nextIdx];
        currentItem.currentValue = newVal;
        this.handleSettingChange(currentItem.id, newVal);
        this.tui.requestRender();
        return true;
      }
      return true;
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

    // Delegate to native SettingsList (handles text typing, arrow navigation, Enter/Space)
    this.settingsList.handleInput?.(data);
    this.tui.requestRender();
    return true;
  }

  public handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.cacheWarning) return this.frame.handleMouse(event);
    const offset = this.listStart;
    if (event.y < offset) return undefined;
    const adjustedEvent: TuiMouseEvent = { ...event, y: event.y - offset, height: Math.max(0, event.height - offset - 1) };
    const anyList = this.settingsList as any;
    if (
      !anyList.submenuComponent &&
      !this.isSearching &&
      event.button === "left" &&
      (event.type === "press" || event.type === "click")
    ) {
      const displayItems: SettingItem[] = anyList.getDisplayItems ? anyList.getDisplayItems() : this.items;
      const rowOffset = anyList.searchEnabled ? 2 : 0;
      const { startIndex, endIndex } = anyList.getVisibleRange(displayItems);
      const itemIndex = startIndex + adjustedEvent.y - rowOffset;
      if (itemIndex >= startIndex && itemIndex < endIndex) {
        const item = displayItems[itemIndex];
        if (isAccordionParentKey(item?.id)) {
          const prefixWidth = visibleWidth(this.listTheme.cursor);
          const chevronX = prefixWidth + visibleWidth(item.label) - 1;
          const onChevron = adjustedEvent.x >= chevronX - 1 && adjustedEvent.x <= chevronX + 1;
          if (event.type === "press") {
            if (onChevron) {
              this.mouseChevronPressId = item.id;
              anyList.selectedIndex = itemIndex;
              this.tui.requestRender();
              return { handled: true, focus: true };
            }
            this.mouseChevronPressId = undefined;
          } else if (event.type === "click" && this.mouseChevronPressId === item.id) {
            this.mouseChevronPressId = undefined;
            anyList.selectedIndex = itemIndex;
            this.setAccordionExpanded(item.id, !this.accordionExpanded[item.id]);
            return { handled: true };
          }
        } else if (event.type === "press") {
          this.mouseChevronPressId = undefined;
        }
      } else if (event.type === "press") {
        this.mouseChevronPressId = undefined;
      }
    }
    const result = this.settingsList.handleMouse?.(adjustedEvent);
    if (result) {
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

  private isParentCurrentlyEnabled(parentKey: AccordionParentKey): boolean {
    const parentItem = this.allItems.find((i) => i.id === parentKey);
    if (parentItem) return parentItem.currentValue.startsWith("enabled");
    if (parentKey === "scout.interceptShell") return this.store.get("scout.interceptShell");
    if (parentKey === "web.enabled") return isWebActive();
    return isSubagentActive();
  }

  private getExternalDisabled(key: EnhancedSettingKey): ExternalDisabledSetting | undefined {
    return getExternalDisabledSetting(this.ctx?.model?.provider, key, {
      subagentModel: this.store.get("subagent.model"),
    });
  }

  private isDisabledByExternal(key: string | undefined): boolean {
    return key !== undefined && Boolean(this.getExternalDisabled(key as EnhancedSettingKey));
  }

  private createNumericSubmenu(
    def: SettingDefinition,
    key: "subagent.maxTurns" | "subagent.timeoutMs"
  ): NonNullable<SettingItem["submenu"]> {
    return (currentValue, done) => {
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
  }

  private getSettingDescription(key: EnhancedSettingKey): string {
    if (key === "git.commitModel") return this.getGitCommitModelDescription();
    const base = SETTING_DEFINITIONS[key].description;
    if (isAntigravityProvider(this.ctx?.model?.provider)) {
      if (key === "session.autoTitle") {
        return `${base} (On Antigravity, forwards agy's own session titles without calling a Pi model)`;
      }
      if (key === "session.titleModel") {
        return `${base} (Applies to Pi models; Antigravity uses agy's own session titles)`;
      }
    }
    return base;
  }

  private getGitCommitModelDescription(): string {
    const base = SETTING_DEFINITIONS["git.commitModel"].description;
    if (
      isAntigravityProvider(this.ctx?.model?.provider) &&
      this.store.get("git.commitModel") === MODEL_SETTING_SESSION_VALUE
    ) {
      return `${base} (Note: Use session model cannot run on Antigravity — choose a non-Antigravity model for /commit and /git)`;
    }
    return base;
  }

  private getSubagentDefaultModeDescription(): string {
    const base = SETTING_DEFINITIONS["subagent.defaultMode"].description;
    const permission = this.store.get("antigravity.toolPermission");
    if (
      isEffectiveSubagentAntigravity(this.ctx?.model?.provider, this.store.get("subagent.model")) &&
      permission !== "always-proceed"
    ) {
      return `${base} (Antigravity subagents run in foreground while Tool Permission is ${permission}; set always-proceed to allow background)`;
    }
    return base;
  }

  private syncSubagentMaxTurnsItem(): void {
    const item = this.allItems.find((entry) => entry.id === "subagent.maxTurns");
    if (!item) return;
    const def = SETTING_DEFINITIONS["subagent.maxTurns"];
    const disabled = this.getExternalDisabled("subagent.maxTurns");
    if (disabled) {
      item.currentValue = "disabled";
      item.values = [];
      delete item.submenu;
      item.description = disabled.description;
    } else {
      item.currentValue = String(this.store.get("subagent.maxTurns"));
      item.values = [];
      item.submenu = this.createNumericSubmenu(def, "subagent.maxTurns");
      item.description = def.description;
    }
  }

  private syncAccordionItemPresentation(): void {
    for (const item of this.allItems) {
      const id = item.id as EnhancedSettingKey;
      const def = SETTING_DEFINITIONS[id];
      const externalDisabled = this.getExternalDisabled(id);
      if (isAccordionParentKey(id)) {
        const expanded = this.accordionExpanded[id];
        const childCount = ACCORDION_CHILD_KEYS_BY_PARENT[id].length;
        item.label = `${def.label} ${expanded ? "▾" : "▸"}`;
        item.currentValue = externalDisabled
          ? "disabled"
          : item.currentValue.startsWith("enabled")
            ? "enabled"
            : "disabled";
        const baseDescription = externalDisabled ? externalDisabled.description : def.description;
        item.description = this.isSearching
          ? baseDescription
          : externalDisabled
            ? expanded
              ? `${baseDescription} (← collapse ${childCount} settings)`
              : `${baseDescription} (→ expand ${childCount} settings)`
            : expanded
              ? `${baseDescription} (← collapse ${childCount} settings · Enter/Space toggle)`
              : `${baseDescription} (→ expand ${childCount} settings · Enter/Space toggle)`;
      } else {
        const parentKey = getAccordionParentKey(id);
        if (parentKey) {
          const childKey = id as AccordionChildKey;
          item.label = this.isSearching ? def.label : getNestedChildLabel(childKey);
          const activeDescription =
            childKey === "subagent.defaultMode" ? this.getSubagentDefaultModeDescription() : def.description;
          item.description = externalDisabled
            ? externalDisabled.description
            : this.isParentCurrentlyEnabled(parentKey)
              ? activeDescription
              : def.description + ACCORDION_DORMANT_SUFFIX_BY_PARENT[parentKey];
        } else if (
          (id === "git.commitModel" || id === "session.autoTitle" || id === "session.titleModel") &&
          !externalDisabled
        ) {
          item.description = this.getSettingDescription(id);
        }
      }
    }
  }

  private getVisibleBrowseItems(): SettingItem[] {
    return this.allItems.filter((item) => {
      const parent = getAccordionParentKey(item.id);
      return !parent || this.accordionExpanded[parent];
    });
  }

  private applySearchFilter(query: string): void {
    const settingsList = this.settingsList as any;
    const trimmed = query.trim();
    this.isSearching = trimmed.length > 0;
    this.syncAccordionItemPresentation();
    if (this.isSearching) {
      const matched = fuzzyFilter(this.allItems, query, (item) => {
        const def = SETTING_DEFINITIONS[item.id as EnhancedSettingKey];
        return def ? def.label : item.label;
      });
      settingsList.items = this.allItems;
      settingsList.filteredItems = matched;
      settingsList.selectedIndex = 0;
      this.items = matched;
    } else {
      const visible = this.getVisibleBrowseItems();
      settingsList.items = visible;
      settingsList.filteredItems = visible;
      settingsList.selectedIndex = 0;
      this.items = visible;
    }
    this.settingsList.invalidate();
  }

  private refreshVisibleItems(): void {
    const settingsList = this.settingsList as any;
    const selectedId = settingsList?.getDisplayItems?.()?.[settingsList.selectedIndex]?.id as string | undefined;
    this.syncAccordionItemPresentation();
    if (this.isSearching) {
      if (settingsList) {
        settingsList.items = this.allItems;
      }
      return;
    }
    const visible = this.getVisibleBrowseItems();
    if (settingsList) {
      settingsList.items = visible;
      settingsList.filteredItems = visible;
      if (selectedId) {
        const nextIdx = visible.findIndex((item) => item.id === selectedId);
        if (nextIdx !== -1) {
          settingsList.selectedIndex = nextIdx;
        } else if (settingsList.selectedIndex >= visible.length) {
          settingsList.selectedIndex = Math.max(0, visible.length - 1);
        }
      }
    }
    this.items = visible;
  }

  private setAccordionExpanded(parentKey: AccordionParentKey, expanded: boolean): void {
    if (this.accordionExpanded[parentKey] === expanded) return;
    this.accordionExpanded[parentKey] = expanded;
    this.refreshVisibleItems();
    this.settingsList.invalidate();
    this.tui.requestRender();
  }

  private handleSettingChange(id: string, newValue: string): void {
    const key = id as EnhancedSettingKey;
    if (this.isDisabledByExternal(key)) return;
    const normalizedValue = newValue;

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

    if (isAccordionParentKey(key)) {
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
      if (key === "subagent.model") {
        this.syncSubagentMaxTurnsItem();
      }
      this.syncAccordionItemPresentation();
      this.settingsList.invalidate();
      this.tui.requestRender();
    } else if (isThinkingSetting(key)) {
      const value = newValue === SESSION_THINKING_LABEL ? SESSION_THINKING_VALUE : THINKING_LEVELS.find((level) => level === newValue);
      if (value) this.store.set(key, value);
    } else if (key === "compaction.thresholdPercent") {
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
    } else if (
      key === "subagent.defaultMode" ||
      key === "usage.contextFormat" ||
      key === "usage.quotaBarMode" ||
      key === "antigravity.toolPermission"
    ) {
      this.store.set(key, newValue as any);
      if (key === "antigravity.toolPermission") {
        this.syncAccordionItemPresentation();
        this.settingsList.invalidate();
        this.tui.requestRender();
      }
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
    if (isAccordionParentKey(key)) {
      this.refreshVisibleItems();
      this.settingsList.invalidate();
      this.tui.requestRender();
    }
  }

  /**
   * Converges Pi's native compaction state for the active model's window.
   * A percent writes `compaction.reserveTokens`; `"default"` removes it so
   * Pi's native limit resumes. Never blocks the settings UI: the in-session
   * guard applies the change immediately; the file takes effect next session.
   */
  private syncNativeCompactionThreshold(
    threshold: import("./types.ts").CompactionThreshold
  ): void {
    const contextWindow =
      this.ctx?.model?.contextWindow ?? this.ctx?.getContextUsage?.()?.contextWindow;
    if (!(contextWindow && contextWindow > 0)) return;
    void import("../threshold.ts")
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
