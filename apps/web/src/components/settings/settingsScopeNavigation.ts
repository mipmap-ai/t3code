import { redirect, type ParsedLocation, type SearchMiddleware } from "@tanstack/react-router";

import { validateSettingsScopeSearch, type SettingsScopeSearch } from "./settingsScope";
import { movedSettingsPath, SETTINGS_SECTION_LABELS, type SettingsPath } from "./settingsSearch";

export function validateSettingsRouteSearch(raw: Record<string, unknown>) {
  const scope = validateSettingsScopeSearch(raw);
  const environmentId = typeof raw.environmentId === "string" ? raw.environmentId.trim() : "";
  // A Bot or task link names its host only to find that one item; it never narrows the scope.
  const itemLink = Object.hasOwn(raw, "botId") || Object.hasOwn(raw, "taskId");
  if (
    environmentId.length > 0 &&
    !itemLink &&
    scope.machine === undefined &&
    scope.project === undefined
  ) {
    return { ...scope, machine: environmentId };
  }
  return scope;
}

const SCOPE_KEYS = [
  "project",
  "machine",
  "checkout",
] as const satisfies readonly (keyof SettingsScopeSearch)[];
const TARGET_INPUT_KEYS = [...SCOPE_KEYS, "environmentId"];

export const retainSettingsScope: SearchMiddleware<SettingsScopeSearch> = ({ search, next }) => {
  const result = next(search);
  if (TARGET_INPUT_KEYS.some((key) => Object.hasOwn(result, key))) return result;
  const previousScope = Object.fromEntries(
    SCOPE_KEYS.filter((key) => search[key] !== undefined).map((key) => [key, search[key]]),
  );
  return { ...previousScope, ...result };
};

const LAST_SETTINGS_PATH_KEY = "t3code:settings:last-section";

type SettingsPathStorage = Pick<Storage, "getItem" | "setItem">;

const browserStorage = (): SettingsPathStorage | null =>
  typeof localStorage === "undefined" ? null : localStorage;

const isSettingsPath = (value: string | null): value is SettingsPath =>
  value !== null && Object.hasOwn(SETTINGS_SECTION_LABELS, value);

/** Opening Settings returns to the section the user last viewed on this device. */
export function rememberSettingsPath(
  pathname: string,
  storage: SettingsPathStorage | null = browserStorage(),
) {
  const path = pathname.replace(/\/+$/, "");
  if (!isSettingsPath(path)) return;
  try {
    storage?.setItem(LAST_SETTINGS_PATH_KEY, path);
  } catch {
    // Private windows and full quotas only lose the convenience.
  }
}

export function lastSettingsPath(
  storage: SettingsPathStorage | null = browserStorage(),
): SettingsPath {
  let stored: string | null = null;
  try {
    stored = storage?.getItem(LAST_SETTINGS_PATH_KEY) ?? null;
  } catch {
    stored = null;
  }
  const current = stored === null ? null : (movedSettingsPath(stored, "") ?? stored);
  return isSettingsPath(current) ? current : "/settings/general";
}

export function redirectSettingsEntry(
  { location }: { location: ParsedLocation },
  storage: SettingsPathStorage | null = browserStorage(),
) {
  const pathname = location.pathname.replace(/\/+$/, "");
  if (pathname === "/settings") {
    // An old anchor link is resolved from General, not from the section viewed last.
    const to = location.hash ? "/settings/general" : lastSettingsPath(storage);
    throw redirect({ to, hash: true, replace: true });
  }
  const moved = movedSettingsPath(pathname, location.hash);
  if (moved) throw redirect({ to: moved, search: true, hash: true, replace: true });
}
