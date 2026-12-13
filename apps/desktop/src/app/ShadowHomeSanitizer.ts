function normalizePosixSeparators(value: string): string {
  return value.replaceAll("\\", "/");
}

export function normalizeLexicalPath(raw: string): string {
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
