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
