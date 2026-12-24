import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";
import { ultraIosCategories } from "./ultraIosCategories";

describe("Ultra iOS notification actions", () => {
  it("requires unlock, never approves directly and only accepts text on a replyable question", () => {
    const categories = ultraIosCategories(mSource);
    expect(
      categories.map(({ identifier, actions }) => [
        identifier,
        actions.map((action) => action.identifier),
      ]),
    ).toEqual([
      ["ULTRA_APPROVAL", ["ultra.review"]],
      ["ULTRA_QUESTION", ["ultra.reply", "ultra.open"]],
      ["ULTRA_OUTCOME", ["ultra.recheck", "ultra.proof"]],
      ["ULTRA_OPEN", ["ultra.open"]],
      ["ULTRA_PROGRESS", ["ultra.open"]],
      ["ULTRA_COMPLETED", ["ultra.open"]],
      ["ULTRA_FAILED", ["ultra.open"]],
      [
        "ULTRA_BOT_FAILED",
        ["ultra.bot.investigate", "ultra.bot.retry", "ultra.bot.pause", "ultra.open"],
      ],
    ]);
    for (const { actions, options } of categories) {
      expect(options).toEqual({ showTitle: false, showSubtitle: false });
      for (const action of actions) {
        expect(action.options).toEqual({
          isAuthenticationRequired: true,
          opensAppToForeground: true,
        });
        expect(Boolean(action.textInput)).toBe(action.identifier === "ultra.reply");
      }
    }
  });
});
