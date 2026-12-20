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
  // A bare retry can refer to the picker. A longer task like "try again with cleanup" cannot.
  if (/^(?:try again|regenerate|re-?roll|four more|4 more)(?: please)?[.!?]*$/iu.test(followUp))
    return draft;
  const retry =
    /^(?:(?:give me|show me|draw|generate|make|try) )?(?:(?:four |4 )?(?:new|different|more) (?:ones|options|designs|avatars)|another (?:set|batch))(?=$|[\s,.!?-])/iu.exec(
      followUp,
    );
  if (retry) {
    const feedback = followUp.slice(retry[0].length).replace(/^[\s,.!?-]+/u, "");
    return !feedback || /^please[.!?]*$/iu.test(feedback)
      ? draft
      : draft + "\nRevision: " + feedback;
  }
  if (
    /^(?:(?:oh )?(?:actually|instead|no)[, ]+)?(?:make (?:it|him|her|them|the avatar) |give (?:it|him|her|them) |try (?:a|an) |i want (?:a|an) )/iu.test(
      input,
    )
  )
    return draft + "\nRevision: " + input;
  return undefined;
}
