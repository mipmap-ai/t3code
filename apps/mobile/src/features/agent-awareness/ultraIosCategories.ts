import type { NotificationCategory } from "expo-notifications";
import { msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export function ultraIosCategories(m: MessageResolver): NotificationCategory[] {
  // Foreground delivery lets Expo restore the response even when iOS has evicted the app.
  const options = { isAuthenticationRequired: true, opensAppToForeground: true };
  const open = { identifier: "ultra.open", buttonTitle: m(msg("Open thread")), options };
  const categories: NotificationCategory[] = [
    {
      identifier: "ULTRA_APPROVAL",
      actions: [{ identifier: "ultra.review", buttonTitle: m(msg("Review request")), options }],
    },
    {
      identifier: "ULTRA_QUESTION",
      actions: [
        {
          identifier: "ultra.reply",
          buttonTitle: m(msg({ context: "verb, button" })`Reply`),
          textInput: {
            submitButtonTitle: m(msg({ context: "verb, sends the message" })`Send`),
            placeholder: m(msg("Reply…")),
          },
          options,
        },
        open,
      ],
    },
    {
      identifier: "ULTRA_OUTCOME",
      actions: [
        { identifier: "ultra.recheck", buttonTitle: m(msg("Run again")), options },
        { identifier: "ultra.proof", buttonTitle: m(msg("View proof")), options },
      ],
    },
    { identifier: "ULTRA_OPEN", actions: [open] },
    { identifier: "ULTRA_PROGRESS", actions: [open] },
    { identifier: "ULTRA_COMPLETED", actions: [open] },
    { identifier: "ULTRA_FAILED", actions: [open] },
    {
      identifier: "ULTRA_BOT_FAILED",
      actions: [
        { identifier: "ultra.bot.investigate", buttonTitle: m(msg("Investigate & fix")), options },
        { identifier: "ultra.bot.retry", buttonTitle: m(msg("Retry bot")), options },
        { identifier: "ultra.bot.pause", buttonTitle: m(msg("Pause bot")), options },
        open,
      ],
    },
  ];
  return categories.map((category) => ({
    ...category,
    options: { showTitle: false, showSubtitle: false },
  }));
}
