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
  if (
    draft &&
    /^(?:(?:oh )?(?:actually|instead|no)[, ]+)?(?:make (?:it|him|her|them|the avatar) |give (?:it|him|her|them) |try (?:a|an) |i want (?:a|an) )/iu.test(
      input,
    )
  )
    return draft + "\nRevision: " + input;
  return undefined;
}
