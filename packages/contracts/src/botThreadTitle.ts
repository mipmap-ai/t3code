/** Bot threads are identified by this title prefix: `◇ <Bot name>` or `◇ <Bot name> · <topic>`. */
export const BOT_THREAD_TITLE_MARK = "◇ ";
const TOPIC_SEPARATOR = " · ";
const MAX_TOPIC_LENGTH = 60;

const GREETING = /^(?:hi|hey|hello|yo|howdy|good (?:morning|afternoon|evening))\b[\s,!.—–-]*/iu;
const POLITE =
  /^(?:please\s+|(?:(?:can|could|would|will) (?:you|u)|(?:would|do) you mind)\s+(?:please\s+)?)/iu;
const GENERIC =
  /^(?:run|run (?:it|now|again)|go|start|now|do it|check(?: now)?|again|continue|please|thanks?|thank you|ok|okay|yes|hi|hey|hello)$/u;

/**
 * A short topic for a new Bot thread from what the user actually typed, or the trigger's name for
 * scheduled runs. Never pass private launch context (source threads, wake text) here: the title is
 * shown in every thread list. Returns undefined when the text says nothing beyond "run".
 */
export function botThreadTopic(input: {
  readonly botName: string;
  readonly assignment: string;
  readonly triggerName?: string | null | undefined;
}): string | undefined {
  const fromTrigger = input.triggerName ? topicFrom(input.triggerName, input.botName) : undefined;
  return fromTrigger ?? topicFrom(input.assignment, input.botName);
}

function topicFrom(text: string, botName: string): string | undefined {
  const line = text
    .split(/\r?\n/u)
    .map((part) =>
      part
        .replace(/^\s*(?:[#>*-]+|\d+[.)])\s+/u, "")
        .replace(/\s+/gu, " ")
        .trim(),
    )
    .find((part) => part.length > 0 && !part.startsWith("```"));
  if (!line) return;
  let topic = line
    .replace(GREETING, "")
    .replace(POLITE, "")
    .replace(/[\s.!,;:]+$/u, "")
    .replace(/[\s,]+please$/iu, "");
  const normalized = topic.toLowerCase().replace(/\?+$/u, "");
  if (topic.length < 3 || GENERIC.test(normalized) || normalized === botName.toLowerCase()) return;
  if (topic.length > MAX_TOPIC_LENGTH) {
    const cut = topic.slice(0, MAX_TOPIC_LENGTH);
    const space = cut.lastIndexOf(" ");
    topic = (space > MAX_TOPIC_LENGTH / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:—–-]+$/u, "");
    topic += "…";
  }
  return topic.charAt(0).toLocaleUpperCase() + topic.slice(1);
}

export function botThreadTitle(botName: string, topic?: string): string {
  return BOT_THREAD_TITLE_MARK + botName + (topic ? TOPIC_SEPARATOR + topic : "");
}

/**
 * Splits a Bot thread title. With the host's Bot names, a name that itself contains " · " is
 * matched exactly; without them, the first separator splits name from topic.
 */
export function parseBotThreadTitle(
  title: string,
  botNames?: readonly string[],
): { readonly botName: string; readonly topic: string | undefined } | undefined {
  if (!title.startsWith(BOT_THREAD_TITLE_MARK)) return;
  const rest = title.slice(BOT_THREAD_TITLE_MARK.length);
  const known = botNames
    ?.filter((name) => rest === name || rest.startsWith(name + TOPIC_SEPARATOR))
    .reduce<string | undefined>(
      (longest, name) => (longest === undefined || name.length > longest.length ? name : longest),
      undefined,
    );
  const split = rest.indexOf(TOPIC_SEPARATOR);
  const botName = known ?? (split === -1 ? rest : rest.slice(0, split));
  const topic = rest.slice(botName.length + TOPIC_SEPARATOR.length).trim();
  return { botName, topic: topic || undefined };
}
