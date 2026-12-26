import { ULTRA_HEADER_NAME } from "@t3tools/shared/appBranding";
import type { DesktopAppBranding } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";

import {
  expandTildePath,
  isLiveT3HomePath,
  isPathWithin,
  normalizeLexicalPath,
  sanitizeAmbientT3HomeEnv,
} from "./ShadowHomeSanitizer.ts";

export { isLiveT3HomePath, sanitizeAmbientT3HomeEnv };

const SHADOW_APP_BASE_NAME = "Ultra";
export const SHADOW_APP_DISPLAY_NAME = ULTRA_HEADER_NAME;
const SHADOW_APP_DEV_DISPLAY_NAME = `${SHADOW_APP_DISPLAY_NAME} (Dev)`;
// Electron strips spaces but keeps parentheses in its User-Agent token, breaking Turnstile in preview sessions.
const SHADOW_APP_PROCESS_NAME = SHADOW_APP_BASE_NAME;
const SHADOW_APP_DEV_PROCESS_NAME = `${SHADOW_APP_BASE_NAME} Dev`;
export const SHADOW_APP_COPYRIGHT =
  "Unofficial build based on the MIT-licensed T3 Code source code. Not affiliated with T3 Tools, Inc.";

export const SHADOW_APP_BUNDLE_ID = "ai.mipmap.desktop";
const SHADOW_APP_USER_MODEL_ID = "ai.mipmap.desktop";
const SHADOW_APP_USER_MODEL_ID_DEV = "ai.mipmap.desktop.dev";

const SHADOW_LINUX_DESKTOP_ENTRY_NAME = "ai.mipmap.desktop.desktop";
const SHADOW_LINUX_DESKTOP_ENTRY_NAME_DEV = "ai.mipmap.desktop.Development.desktop";

export const SHADOW_PROTOCOL_SCHEME = "mipmap-desktop";
export const SHADOW_PROTOCOL_SCHEME_DEV = "mipmap-desktop-dev";

export const SHADOW_HOME_DIR_NAME = ".mipmap-desktop";
const SHADOW_USER_DATA_DIR_NAME = "mipmap-desktop";
const SHADOW_USER_DATA_DIR_NAME_DEV = "mipmap-desktop-dev";
const SHADOW_EXPLICIT_HOME_USER_DATA_SUBDIR = "electron-user-data";

export const SHADOW_UPDATES_DISABLED_REASON = "Automatic updates are disabled in Ultra builds.";
export const SHADOW_CLI_COMMAND_DISABLED_REASON =
  "Global t3 CLI installation is disabled in Ultra builds to avoid overwriting the live t3 command.";

export type JoinPath = (first: string, ...segments: string[]) => string;

export function sanitizeShadowT3Home(
  t3Home: Option.Option<string>,
  homeDirectory: string,
): Option.Option<string> {
  if (Option.isNone(t3Home)) {
    return Option.none();
  }
  const trimmed = t3Home.value.trim();
  if (trimmed.length === 0 || isLiveT3HomePath(trimmed, homeDirectory)) {
    return Option.none();
  }
  return Option.some(expandTildePath(trimmed, homeDirectory));
}

const CF_BUNDLE_VERSION_PATTERN =
  /<key>\s*CFBundleVersion\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/u;

export function extractMacOsBundleVersion(plistXml: string, appVersion: string): string | null {
  const match = CF_BUNDLE_VERSION_PATTERN.exec(plistXml);
  const raw = match?.[1]?.trim();
  if (!raw || raw === appVersion.trim()) {
    return null;
  }
  return raw;
}

export function resolveShadowDesktopAppBranding(input: {
  readonly isDevelopment: boolean;
  readonly buildNumber?: string | null;
}): DesktopAppBranding {
  const stageLabel = input.isDevelopment ? "Dev" : "Beta";
  const buildNumber = input.buildNumber?.trim() || null;
  return {
    baseName: SHADOW_APP_BASE_NAME,
    stageLabel,
    displayName: input.isDevelopment ? SHADOW_APP_DEV_DISPLAY_NAME : SHADOW_APP_DISPLAY_NAME,
    ...(buildNumber ? { buildNumber } : {}),
  };
}

export function resolveShadowProcessName(isDevelopment: boolean): string {
  return isDevelopment ? SHADOW_APP_DEV_PROCESS_NAME : SHADOW_APP_PROCESS_NAME;
}

export function resolveShadowAppUserModelId(isDevelopment: boolean): string {
  return isDevelopment ? SHADOW_APP_USER_MODEL_ID_DEV : SHADOW_APP_USER_MODEL_ID;
}

export function resolveShadowLinuxDesktopEntryName(isDevelopment: boolean): string {
  return isDevelopment ? SHADOW_LINUX_DESKTOP_ENTRY_NAME_DEV : SHADOW_LINUX_DESKTOP_ENTRY_NAME;
}

function resolveShadowUserDataDirName(isDevelopment: boolean): string {
  return isDevelopment ? SHADOW_USER_DATA_DIR_NAME_DEV : SHADOW_USER_DATA_DIR_NAME;
}

export function resolveShadowBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  return Option.getOrElse(sanitizeShadowT3Home(input.t3Home, input.homeDirectory), () =>
    input.joinPath(input.homeDirectory, SHADOW_HOME_DIR_NAME),
  );
}

export function resolveShadowStateDir(input: {
  readonly baseDir: string;
  readonly homeDirectory: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const sanitized = sanitizeShadowT3Home(input.t3Home, input.homeDirectory);
  const useDevSubdir = input.isDevelopment && Option.isNone(sanitized);
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}

export function resolveShadowUserDataPath(input: {
  readonly appDataDirectory: string;
  readonly homeDirectory: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const sanitized = sanitizeShadowT3Home(input.t3Home, input.homeDirectory);
  if (Option.isSome(sanitized)) {
    return input.joinPath(sanitized.value, SHADOW_EXPLICIT_HOME_USER_DATA_SUBDIR);
  }
  return input.joinPath(input.appDataDirectory, resolveShadowUserDataDirName(input.isDevelopment));
}

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:") {
      return false;
    }
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]" ||
      parsed.hostname === "::1"
    );
  } catch {
    return false;
  }
}

export function isIsolatedPatcherLaunchAllowed(input: {
  readonly baseDir: string;
  readonly homeDirectory: string;
  readonly cwd: string;
  readonly log: string;
  readonly args: ReadonlyArray<string>;
}): boolean {
  if (isLiveT3HomePath(input.baseDir, input.homeDirectory)) {
    return false;
  }
  if (isLiveT3HomePath(input.cwd, input.homeDirectory)) {
    return false;
  }
  if (normalizeLexicalPath(input.cwd) === normalizeLexicalPath(input.homeDirectory)) {
    return false;
  }
  if (!isPathWithin(input.log, input.baseDir)) {
    return false;
  }
  if (!isPathWithin(input.baseDir, input.cwd) && !isPathWithin(input.cwd, input.baseDir)) {
    return false;
  }
  const userdataIndex = input.args.indexOf("--userdata");
  if (userdataIndex !== -1) {
    const userdataArg = input.args[userdataIndex + 1];
    if (userdataArg === undefined || !isPathWithin(userdataArg, input.baseDir)) {
      return false;
    }
  }
  return true;
}
