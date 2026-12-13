import type { DesktopAppBranding } from "@t3tools/contracts";
import * as Option from "effect/Option";

export const SHADOW_APP_BASE_NAME = "Mipmap Desktop";
export const SHADOW_APP_DISPLAY_NAME = "Mipmap Desktop";
export const SHADOW_APP_DEV_DISPLAY_NAME = "Mipmap Desktop (Dev)";
// Electron strips spaces but keeps parentheses in its User-Agent token, breaking Turnstile in preview sessions.
export const SHADOW_APP_PROCESS_NAME = "Mipmap Desktop";
export const SHADOW_APP_DEV_PROCESS_NAME = "Mipmap Desktop Dev";
export const SHADOW_APP_COPYRIGHT =
  "Unofficial build based on the MIT-licensed T3 Code source code. Not affiliated with T3 Tools, Inc.";

export const SHADOW_APP_BUNDLE_ID = "ai.mipmap.desktop";
export const SHADOW_APP_USER_MODEL_ID = "ai.mipmap.desktop";
export const SHADOW_APP_USER_MODEL_ID_DEV = "ai.mipmap.desktop.dev";

export const SHADOW_LINUX_DESKTOP_ENTRY_NAME = "ai.mipmap.desktop.desktop";
export const SHADOW_LINUX_DESKTOP_ENTRY_NAME_DEV = "ai.mipmap.desktop.Development.desktop";
export const SHADOW_LINUX_STARTUP_WM_CLASS = "ai.mipmap.desktop";
export const SHADOW_LINUX_EXECUTABLE_NAME = "mipmap-desktop";

export const SHADOW_PROTOCOL_SCHEME = "mipmap-desktop";
export const SHADOW_PROTOCOL_SCHEME_DEV = "mipmap-desktop-dev";

export const SHADOW_HOME_DIR_NAME = ".mipmap-desktop";
export const SHADOW_USER_DATA_DIR_NAME = "mipmap-desktop";
export const SHADOW_USER_DATA_DIR_NAME_DEV = "mipmap-desktop-dev";
export const SHADOW_EXPLICIT_HOME_USER_DATA_SUBDIR = "electron-user-data";
export const SHADOW_COMPILE_CACHE_DIR_NAME = "mipmap-desktop";

export const SHADOW_UPDATES_DISABLED_REASON =
  "Automatic updates are disabled in Mipmap Desktop builds.";
export const SHADOW_PATCH_UPDATES_DISABLED_REASON =
  "T3 Patcher updates are disabled in Mipmap Desktop builds.";
export const SHADOW_CLI_COMMAND_DISABLED_REASON =
  "Global t3 CLI installation is disabled in Mipmap Desktop builds to avoid overwriting the live t3 command.";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizePosixSeparators(value: string): string {
  return value.replaceAll("\\", "/");
}

function normalizeLexicalPath(raw: string): string {
  const unified = normalizePosixSeparators(raw.trim());
  if (unified.length === 0) return "";
  const hasLeadingSlash = unified.startsWith("/");
  const driveMatch = /^[A-Za-z]:/u.exec(unified);
  const prefix = driveMatch ? driveMatch[0].toLowerCase() : hasLeadingSlash ? "/" : "";
  const body = driveMatch ? unified.slice(2) : unified;
  const segments: Array<string> = [];
  for (const part of body.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (prefix.length === 0) {
        segments.push("..");
      }
      continue;
    }
    segments.push(part);
  }
  if (driveMatch) {
    return `${prefix}/${segments.join("/")}`;
  }
  return prefix === "/" ? `/${segments.join("/")}` : segments.join("/");
}

export function expandTildePath(raw: string, homeDirectory: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDirectory;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const base = homeDirectory.replace(/[\\/]+$/u, "");
    return `${base}/${trimmed.slice(2)}`;
  }
  return trimmed;
}

export function isPathWithin(candidatePath: string, parentPath: string): boolean {
  const normalizedCandidate = normalizeLexicalPath(candidatePath);
  const normalizedParent = normalizeLexicalPath(parentPath);
  if (normalizedCandidate.length === 0 || normalizedParent.length === 0) {
    return false;
  }
  if (normalizedCandidate === normalizedParent) {
    return true;
  }
  const prefix = normalizedParent.endsWith("/") ? normalizedParent : `${normalizedParent}/`;
  return normalizedCandidate.startsWith(prefix);
}

export function isLiveT3HomePath(candidate: string, homeDirectory: string): boolean {
  const expanded = expandTildePath(candidate, homeDirectory);
  const liveT3Home = `${homeDirectory.replace(/[\\/]+$/u, "")}/.t3`;
  return isPathWithin(expanded, liveT3Home);
}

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

export function sanitizeAmbientT3HomeEnv(
  env: Record<string, string | undefined>,
  homeDirectory: string,
): boolean {
  const raw = env.T3CODE_HOME;
  if (raw === undefined) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || isLiveT3HomePath(trimmed, homeDirectory)) {
    delete env.T3CODE_HOME;
    return true;
  }
  return false;
}

export function resolveShadowDesktopAppBranding(input: {
  readonly isDevelopment: boolean;
}): DesktopAppBranding {
  const stageLabel = input.isDevelopment ? "Dev" : "Beta";
  return {
    baseName: SHADOW_APP_BASE_NAME,
    stageLabel,
    displayName: input.isDevelopment ? SHADOW_APP_DEV_DISPLAY_NAME : SHADOW_APP_DISPLAY_NAME,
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

export function resolveShadowProtocolScheme(isDevelopment: boolean): string {
  return isDevelopment ? SHADOW_PROTOCOL_SCHEME_DEV : SHADOW_PROTOCOL_SCHEME;
}

export function resolveShadowUserDataDirName(isDevelopment: boolean): string {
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
