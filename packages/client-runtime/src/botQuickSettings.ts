import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";

/** The Bot settings a chat edits beside its conversation; the full editor keeps the rest. */
const BOT_QUICK_SETTINGS_FIELDS = [
  "name",
  "instructions",
  "modelSelection",
  "fallbackModelSelection",
  "runtimeMode",
] as const;
export type BotQuickSettingsField = (typeof BOT_QUICK_SETTINGS_FIELDS)[number];

export interface BotQuickSettingsValues {
  readonly name: string;
  readonly instructions: string;
  readonly modelSelection: ModelSelection;
  /** Null for none. */
  readonly fallbackModelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
}

export type BotQuickSettingsEdits = Partial<BotQuickSettingsValues>;

function botQuickSettingsValues(bot: UltraBot): BotQuickSettingsValues {
  return {
    name: bot.name,
    instructions: bot.instructions,
    modelSelection: bot.modelSelection,
    fallbackModelSelection: bot.fallbackModelSelection ?? null,
    runtimeMode: bot.runtimeMode,
  };
}

function sameModel(left: ModelSelection | null, right: ModelSelection | null): boolean {
  if (left === null || right === null) return left === right;
  const options = (selection: ModelSelection) =>
    JSON.stringify([...(selection.options ?? [])].sort((a, b) => a.id.localeCompare(b.id)));
  return (
    left.instanceId === right.instanceId &&
    left.model === right.model &&
    options(left) === options(right)
  );
}

function sameValue<F extends BotQuickSettingsField>(
  field: F,
  left: BotQuickSettingsValues[F],
  right: BotQuickSettingsValues[F],
): boolean {
  return field === "modelSelection" || field === "fallbackModelSelection"
    ? sameModel(left as ModelSelection | null, right as ModelSelection | null)
    : left === right;
}

/** The fields whose edit differs from the Bot as saved now, in form order. */
export function botQuickSettingsDirtyFields(
  bot: UltraBot,
  edits: BotQuickSettingsEdits | undefined,
): readonly BotQuickSettingsField[] {
  if (!edits) return [];
  const saved = botQuickSettingsValues(bot);
  return BOT_QUICK_SETTINGS_FIELDS.filter(
    (field) => edits[field] !== undefined && !sameValue(field, edits[field], saved[field]),
  );
}

/** What the form shows: the saved Bot with this device's unsaved edits on top. */
export function botQuickSettingsDraft(
  bot: UltraBot,
  edits: BotQuickSettingsEdits | undefined,
): BotQuickSettingsValues {
  return { ...botQuickSettingsValues(bot), ...edits };
}

/** Why the draft can't be saved yet; the host refuses an empty name or instructions. */
export function botQuickSettingsSaveBlock(
  draft: BotQuickSettingsValues,
): "name-required" | "instructions-required" | null {
  if (draft.name.trim().length === 0) return "name-required";
  if (draft.instructions.trim().length === 0) return "instructions-required";
  return null;
}

/** The whole Bot to save: only the edited fields change, so its other settings stay as saved. */
export function applyBotQuickSettings(bot: UltraBot, edits: BotQuickSettingsEdits): UltraBot {
  const dirty = new Set(botQuickSettingsDirtyFields(bot, edits));
  const draft = botQuickSettingsDraft(bot, edits);
  return {
    ...bot,
    ...(dirty.has("name") ? { name: draft.name.trim() } : {}),
    ...(dirty.has("instructions") ? { instructions: draft.instructions.trim() } : {}),
    ...(dirty.has("modelSelection") ? { modelSelection: draft.modelSelection } : {}),
    ...(dirty.has("fallbackModelSelection")
      ? { fallbackModelSelection: draft.fallbackModelSelection }
      : {}),
    ...(dirty.has("runtimeMode") ? { runtimeMode: draft.runtimeMode } : {}),
  };
}

export const botQuickSettingsKey = (environmentId: EnvironmentId, botId: string) =>
  `${environmentId}\u0000${botId}`;

interface BotQuickSettingsEntry {
  readonly edits: BotQuickSettingsEdits;
  readonly scrollY: number;
}

const EMPTY_ENTRY: BotQuickSettingsEntry = { edits: {}, scrollY: 0 };

/**
 * Unsaved edits and scroll position per Bot, kept outside any pane so closing the pane, folding
 * the device or resizing the window never loses them.
 */
export function createBotQuickSettingsStore() {
  let entries: ReadonlyMap<string, BotQuickSettingsEntry> = new Map();
  const listeners = new Set<() => void>();
  const write = (key: string, next: BotQuickSettingsEntry | null) => {
    const copy = new Map(entries);
    if (next === null) copy.delete(key);
    else copy.set(key, next);
    entries = copy;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: (key: string): BotQuickSettingsEntry => entries.get(key) ?? EMPTY_ENTRY,
    edit<F extends BotQuickSettingsField>(key: string, field: F, value: BotQuickSettingsValues[F]) {
      const current = entries.get(key) ?? EMPTY_ENTRY;
      write(key, { ...current, edits: { ...current.edits, [field]: value } });
    },
    /** Drops the edits (Discard, or a landed Save) and keeps the scroll position. */
    discard(key: string) {
      const current = entries.get(key);
      if (current) write(key, { ...current, edits: {} });
    },
    setScrollY(key: string, scrollY: number) {
      const current = entries.get(key) ?? EMPTY_ENTRY;
      // Scroll position alone doesn't notify: no one renders from it while scrolling.
      const copy = new Map(entries);
      copy.set(key, { ...current, scrollY });
      entries = copy;
    },
  };
}

export type BotQuickSettingsStore = ReturnType<typeof createBotQuickSettingsStore>;

/** One store per app, shared by the chat pane wherever it shows. */
export const botQuickSettingsStore = createBotQuickSettingsStore();

export function botQuickSettingsHasEdits(
  store: BotQuickSettingsStore,
  key: string,
  bot: UltraBot | null,
): boolean {
  const { edits } = store.get(key);
  return bot === null
    ? Object.values(edits).some((value) => value !== undefined)
    : botQuickSettingsDirtyFields(bot, edits).length > 0;
}
