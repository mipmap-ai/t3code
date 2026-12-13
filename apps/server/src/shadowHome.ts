export const SHADOW_DEFAULT_HOME_DIR_NAME = ".mipmap-desktop";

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

function expandTildePath(raw: string, homeDirectory: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDirectory;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const base = homeDirectory.replace(/[\\/]+$/u, "");
    return `${base}/${trimmed.slice(2)}`;
  }
  return trimmed;
}

export function isLiveT3HomePath(candidate: string, homeDirectory: string): boolean {
  const expanded = normalizeLexicalPath(expandTildePath(candidate, homeDirectory));
  const liveT3Home = normalizeLexicalPath(`${homeDirectory.replace(/[\\/]+$/u, "")}/.t3`);
  if (expanded.length === 0 || liveT3Home.length === 0) return false;
  if (expanded === liveT3Home) return true;
  const prefix = liveT3Home.endsWith("/") ? liveT3Home : `${liveT3Home}/`;
  return expanded.startsWith(prefix);
}

/**
 * Ensures the bundled Mipmap Desktop server CLI never falls back to live `~/.t3`
 * or honors an ambient `T3CODE_HOME` pointing to/inside `~/.t3`.
 */
export function sanitizeServerAmbientHome(
  env: Record<string, string | undefined>,
  homeDirectory: string,
): string {
  const defaultShadowHome = `${homeDirectory.replace(/[\\/]+$/u, "")}/${SHADOW_DEFAULT_HOME_DIR_NAME}`;
  const raw = env.T3CODE_HOME?.trim();
  if (!raw || isLiveT3HomePath(raw, homeDirectory)) {
    env.T3CODE_HOME = defaultShadowHome;
    return defaultShadowHome;
  }
  return raw;
}
