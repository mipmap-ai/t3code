import { ULTRA_HEADER_NAME } from "@t3tools/shared/appBranding";

export const ULTRA_APPLICATION_ID = "ai.mipmap.ultra";

export function resolveMobileHeaderName(applicationId: string | undefined) {
  return applicationId === ULTRA_APPLICATION_ID ? ULTRA_HEADER_NAME : "T3 Code";
}

export type MobileStageLabel = "Dev" | "Nightly";

export function resolveMobileStageLabel(appVariant: unknown): MobileStageLabel | null {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (appVariant === "development") return "Dev";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (appVariant === "preview") return "Nightly";
  return null;
}
