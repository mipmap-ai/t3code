import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

/** Whether the flat, edge-to-edge Supernova layout replaces the shared cards and pills. */
export function useSupernovaFlat(): boolean {
  return useAppearancePreferences().themeId === "supernova";
}
