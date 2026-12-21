import type { AvatarUndoOutcome } from "./BotAvatarServiceTag.ts";

const UNDO_REQUEST =
  /^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:undo (?:the |your |my )?(?:last )?avatar(?: change| update)?|(?:restore|bring back|go back to|revert to|use) (?:the |your |my )?(?:previous|old|last) avatar|(?:change|switch) (?:your |the )?avatar back|revert (?:your |the )?avatar)(?<everywhere>\s+(?:everywhere|(?:on|across|for|from) (?:all|every|each)(?: of)?(?: (?:the|my|your))? (?:machines?|hosts?|computers?|devices?|environments?)))?(?: please)?[.!?]*$/iu;

/** Only an explicit request undoes, and only an explicit "everywhere" reaches other hosts. */
export function avatarUndoScope(text: string): "here" | "everywhere" | undefined {
  const match = UNDO_REQUEST.exec(text.trim());
  if (!match) return undefined;
  return match.groups?.everywhere ? "everywhere" : "here";
}

export function isAvatarUndo(text: string) {
  return avatarUndoScope(text) !== undefined;
}

const list = (names: ReadonlyArray<string>) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** One plain reply naming every host the undo reached, missed or skipped. */
export function describeAvatarUndo(outcome: AvatarUndoOutcome, everywhere: boolean): string {
  const restored = [...(outcome.here === "restored" ? ["this host"] : []), ...outcome.restored];
  const parts: string[] = [];
  if (restored.length) parts.push(`Restored my previous avatar on ${list(restored)}.`);
  if (outcome.here === "failed")
    parts.push("I couldn’t restore it on this host. Check the current avatar and try again.");
  if (outcome.unreachable.length)
    parts.push(
      `I couldn’t reach ${list(outcome.unreachable)}. Open T3 Code connected to ${outcome.unreachable.length > 1 ? "them" : "it"} and ask again to undo there.`,
    );
  if (outcome.changed.length)
    parts.push(
      `I left ${list(outcome.changed)} alone because ${outcome.changed.length > 1 ? "their avatars have" : "its avatar has"} changed since.`,
    );
  if (outcome.here === "unchanged" && !everywhere)
    parts.push(
      "That change didn’t touch this host. Ask me to undo the avatar change on all machines to undo it on the others.",
    );
  if (!parts.length)
    return outcome.here === "unchanged"
      ? "That change didn’t touch this host, and no other host needed undoing."
      : "There’s no earlier avatar saved on this host.";
  return parts.join(" ");
}

/** Only an explicit design request can spend a render. Never forward conversation history. */
export function avatarBrief(text: string, draft?: string): string | undefined {
  const input = text.trim();
  const request =
    /^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:(?:update|change|make|set|redesign|create|draw|generate)\s+(?:(?:your|the|my|a|an)\s+)?(?:new\s+)?(?:bot\s+)?avatar|i (?:want|would like) (?:your|the|my|a|an) (?:bot )?avatar)\b[\s.:,!?-]*(.*)$/isu.exec(
      input,
    );
  if (request) {
    return request[1]!
      .replace(/^(?:to be|to look like|to|as|of|into|you are|u are|you're)\s+/iu, "")
      .trim();
  }
  if (!draft) return undefined;

  const followUp = input
    .replace(/^(?:h+m+|meh|nope|nah|no|oh)[\s,.!?-]+/iu, "")
    .replace(
      /^(?:(?:i(?:'m| am) )?not feelin(?:\s*g)? (?:it|these|them)|i don['’]?t like (?:these|them))[\s,.!?-]+/iu,
      "",
    )
    .replace(/^(?:please |(?:can|could|would) you )/iu, "");
  if (/^(?:re-?roll|four more|4 more)(?: please)?[.!?]*$/iu.test(followUp)) return draft;
  const retry =
    /^(?:(?:give me|show me|draw|generate|make|try) )?(?:(?:four |4 )?(?:new|different|more) (?:ones|options|designs|avatars)|another (?:set|batch))(?=$|[\s,.!?-])/iu.exec(
      followUp,
    );
  let revision = input;
  if (retry) {
    revision = followUp.slice(retry[0].length).replace(/^[\s,.!?-]+/u, "");
    if (!revision || /^please[.!?]*$/iu.test(revision)) return draft;
  } else if (!isAvatarDraftRevision(input)) {
    return undefined;
  }
  const combined = draft + "\nRevision: " + revision;
  if (combined.length <= 512) return combined;
  const base = draft.split("\nRevision: ")[0]!.trim();
  const latest = base + "\nRevision: " + revision;
  return latest.length <= 512 ? latest : revision;
}

function isAvatarDraftRevision(input: string): boolean {
  if (/^(?:please )?(?:don['’]?t|do not|never)\b/iu.test(input)) return false;
  if (/^(?:try again|regenerate|redo)\b/iu.test(input))
    return /^(?:try again|regenerate|redo)(?: the avatars?)?[.!?]*$/iu.test(input);
  const isQuestion = input.endsWith("?");
  if (
    isQuestion &&
    !/^(?:please\s+)?(?:can|could|would) you\s+(?:make|give|try|regenerate|redo|change|add|remove)\b/iu.test(
      input,
    )
  ) {
    return false;
  }
  return /\b(?:new ones?|try again|another (?:set|batch|try|round|go)|different (?:ones?|options?|designs?|style)|more options?|regenerate|redo|start over|none of (?:these|them)|not feelin\s*g? (?:it|these|them)|don'?t like (?:it|these|them)|make (?:it|him|her|them|the avatar)\b|give (?:it|him|her|them|me)\b|try (?:a|an|more|less)\b|i want (?:a|an|it|more|less)\b|(?:doesn'?t|does not|dont|don'?t)\s+(?:really\s+)?look\b|looks? (?:too|more|less|like)\b|change (?:the|its|his|her)\b|add\s+\w+|remove (?:the|its)\b|more [a-z]+|less [a-z]+|instead\b)/iu.test(
    input,
  );
}
