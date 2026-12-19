import type { SidebarRowLayout, SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";

export * from "@t3tools/client-runtime/thread-row-layout";

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

function withoutStraySpacers(tokens: ReadonlyArray<SidebarRowToken>) {
  return tokens.filter(
    (token, index) =>
      token.id !== "spacer" ||
      (index > 0 &&
        index < tokens.length - 1 &&
        tokens[index - 1]?.id !== "spacer" &&
        tokens.slice(index + 1).some((next) => next.id !== "spacer")),
  );
}

/** Places a bot thread's title (icon + name) on the first line while preserving the trailing time slot. */
export function resolveBotThreadRowLayout(
  layout: SidebarRowLayout,
  botThread: boolean,
): SidebarRowLayout {
  if (!botThread || layout.top.some((token) => token.id === "title")) return layout;
  const titleSourceLine = (["middle", "bottom"] as const).find((line) =>
    layout[line].some((token) => token.id === "title"),
  );
  if (!titleSourceLine) return layout;
  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  const topContent = withoutStraySpacers(layout.top.filter((token) => token !== slotTime));
  const titleTokens = layout[titleSourceLine];
  return {
    ...layout,
    top: slotTime ? [...titleTokens, slotTime] : [...titleTokens],
    [titleSourceLine]: topContent,
  };
}

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}
