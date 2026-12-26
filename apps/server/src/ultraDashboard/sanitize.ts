import type { UltraDiagnosticEvent } from "@t3tools/contracts/ultraServerDashboard";

const MAX_SUMMARY = 300;
export const MAX_EVENTS = 200;

const patterns: ReadonlyArray<readonly [RegExp, string]> = [
  // JWTs and other dotted base64url tokens.
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[token]"],
  [
    /\b(?:bearer|dpop|token|secret|password|api[_-]?key|authorization)\b\s*[:=]?\s*\S+/gi,
    "[credential]",
  ],
  [/\b(?:sk|pk|ghp|gho|ghs|xox[abpr])[-_][\w-]{10,}/g, "[credential]"],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[ip]"],
  [/\b[\da-f]{32,}\b/gi, "[hex]"],
  [/\b[\w-]+\.ts\.net\b/gi, "[host]"],
];

/** Redacts what a shared diagnostics file must not carry; counts each replacement. */
export function makeSanitizer(input: {
  readonly homeDir: string;
  readonly hostNames: ReadonlyArray<string>;
}) {
  let redactions = 0;
  const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hosts = input.hostNames
    .filter((name) => name.trim().length > 2)
    .map((name) => new RegExp(literal(name), "gi"));
  const home = input.homeDir.length > 1 ? new RegExp(literal(input.homeDir), "g") : null;

  const text = (value: string) => {
    let result = home === null ? value : value.replace(home, "~");
    for (const host of hosts) {
      result = result.replace(host, () => {
        redactions += 1;
        return "[host]";
      });
    }
    for (const [pattern, replacement] of patterns) {
      result = result.replace(pattern, () => {
        redactions += 1;
        return replacement;
      });
    }
    // Absolute paths outside home name other users and volumes.
    result = result.replace(
      /(?<![\w~])\/(?:Users|home|Volumes|private|var\/folders)\/[^\s"'`)]+/g,
      () => {
        redactions += 1;
        return "[path]";
      },
    );
    return result.length > MAX_SUMMARY ? `${result.slice(0, MAX_SUMMARY - 1)}…` : result;
  };

  const events = (list: ReadonlyArray<UltraDiagnosticEvent>): Array<UltraDiagnosticEvent> =>
    list.slice(-MAX_EVENTS).map((event) => ({
      at: event.at,
      kind: text(event.kind).slice(0, 60) || "event",
      summary: text(event.summary),
    }));

  return { text, events, redactions: () => redactions };
}
