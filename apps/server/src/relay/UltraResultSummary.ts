/** One phone-sized line from a finished turn, and whether that turn ended by asking the user. */
export interface ResultSummary {
  readonly line?: string;
  readonly ask?: string;
}

const LABELLED = /^[^\p{L}\p{N}]*(summary|tl;?dr|next)\s*:\s*/iu;
// Closing courtesies invite a reply without needing one.
const COURTESY =
  /\b(?:let me know|tell me|say so|just ask|happy to|feel free)\b.{0,24}\b(?:if|anything|whenever)\b/iu;
const REQUEST =
  /^(?:please|kindly)\s(?!note|see\b|refer|be aware|find\b)|^(?:pick|choose|select) (?:one|between|from|an? (?:option|direction|design))\b|\b(?:can['’]?t|cannot|won['’]?t)\b.{0,60}\b(?:until|unless) you\b|(?:^|[,;:—–]\s|\b(?:and|or|then|please|just)\s)(?:tell me|let me know|reply with|send me|confirm)\b.{0,60}\b(?:when|once|which|whether|what|how|you(?:'re| are| have|'ve)|i['’]m|to (?:proceed|continue|go ahead))\b|\b(?:waiting|holding|blocked)\b(?:(?!\b(?:on|for)\b).){0,24}\b(?:on|for) (?:you\b(?! to finish)|your\b)|\b(?:needs?|requires?) your (?:approval|answer|input|decision|ok|okay|go-ahead|sign-?in|call)\b|\byour (?:call|pick|decision)\s*:|\bi need you(?: to|r)\b|\byou(?:'ll| will)? need to (?:sign|log|approve|choose|pick|confirm)\b/iu;

// Punctuation inside code and link names does not end a sentence.
const MARK = "\uE000";
const quoted = (name: string) => name.replaceAll("?", MARK);

function plain(line: string) {
  return line
    .replace(/`[^`]*`/gu, quoted)
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[((?:\\.|[^\]\\])*)\]\([^)]*\)/gu, (_, name: string) => quoted(name))
    .replace(/\\([^\p{L}\p{N}\s])/gu, "$1")
    .replace(/^\s*(?:>+\s*|#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)+/u, "")
    .replace(/\*\*|__|~~|`/gu, "")
    .replace(/(^|[\s("“])[*_](?=\S)|(?<=\S)[*_](?=[\s).,;:!?"”]|$)/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

const sentences = (text: string) => text.split(/(?<=[.?!？。]["'”’)]*)\s+/u).filter(Boolean);

// "Why did it fail? The cache was stale." and "Is it safe? Yes." answer themselves.
const ANSWER = /^(?:yes|yep|nope?(?=[\s,.:;!—–-]+(?!rush|hurry|pressure))|by|because)\b/iu;
const RHETORICAL =
  /^(?:why|how (?:come|did|does)|what (?:happened|changed|caused|broke|went wrong))\b/iu;

// An offer addressed to the user counts wherever it sits, since a long report can follow it.
const OFFER = /^(?:(?:do|would) you (?:want|like)|want me to|(?:should|shall) (?:i|we))\b/iu;

const asks = (sentence: string, index: number, all: ReadonlyArray<string>) =>
  !COURTESY.test(sentence) &&
  (REQUEST.test(sentence) ||
    (/[?？]["'”’)]*$/u.test(sentence) &&
      !(RHETORICAL.test(sentence) && index < all.length - 1) &&
      !ANSWER.test(all[index + 1] ?? "")));

// Agents can print megabytes on one line, and only the opening and the close are read.
const MAX_LINE = 2_000;
const HEAD = 16_000;
const TAIL = 32_000;
const bounded = (text: string) =>
  text.length <= HEAD + TAIL ? text : text.slice(0, HEAD) + "\n" + text.slice(-TAIL);

export function summarizeResult(text: string): ResultSummary {
  const lines = bounded(text)
    .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1.*$|$(?![\s\S]))/gmu, "")
    .split("\n")
    .flatMap((full) => {
      const raw = full.slice(0, MAX_LINE);
      if (/^\s*(?:\||[-*_]{3,}\s*$|<)/u.test(raw)) return [];
      const value = plain(raw);
      if (!/\p{L}/u.test(value)) return [];
      const label = LABELLED.exec(value)?.[1]?.toLowerCase();
      return [
        {
          label: label === undefined ? null : label === "next" ? "next" : "summary",
          heading: /^\s*#{1,6}\s/u.test(raw),
          aside: /^\s*(?:[-*+]\s|\d+[.)]\s|\()/u.test(raw),
          quote: /^\s*>/u.test(raw),
          text: value.replace(LABELLED, ""),
        },
      ];
    });
  const summary =
    lines.find((line) => line.label === "summary" && line.text) ??
    lines.find((line) => !line.heading && line.text) ??
    lines[0];
  // Questions asked mid-report are usually rhetorical; the opening line and the close are not.
  const next = lines.findLastIndex((line) => line.label === "next");
  const prose = lines.filter((line) => !line.aside && !line.heading && !line.quote).slice(-3);
  const close = lines.filter(
    (line, index) =>
      !line.quote &&
      (prose.includes(line) ||
        (OFFER.test(line.text) && !line.aside) ||
        index >= (next === -1 ? Math.max(1, lines.length - 2) : next)),
  );
  // An opening question the rest of its own line moves past was not left for the user.
  const opening = summary
    ? sentences(summary.text).filter(
        (sentence, index, all) =>
          asks(sentence, index, all) &&
          (index === all.length - 1 || REQUEST.test(sentence) || OFFER.test(sentence)),
      )
    : [];
  const ask = [...opening, ...close.flatMap((line) => sentences(line.text).filter(asks))].at(0);
  const shown = (value: string) => value.replaceAll(MARK, "?");
  return {
    ...(summary?.text ? { line: shown(summary.text) } : {}),
    ...(ask ? { ask: shown(ask) } : {}),
  };
}
