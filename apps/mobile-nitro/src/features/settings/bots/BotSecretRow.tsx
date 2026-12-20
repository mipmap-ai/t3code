import { msg } from "gt-i18n";

import { useMessages } from "../../../i18n/messages.ts";
import { GroupedRow } from "../../../ui/Grouped.tsx";
import { promptSecret } from "../../../ui/uikit.ts";

/**
 * One destination's webhook signing secret, typed into the native secure prompt. The value is
 * never shown, stored or offered to another destination.
 */
export function BotSecretRow(props: {
  readonly title: string;
  readonly entered: boolean;
  readonly disabled?: boolean;
  readonly onEntered: (secret: string) => void;
}) {
  const m = useMessages();
  return (
    <GroupedRow
      icon="key"
      title={props.title}
      subtitle={
        props.entered ? m(msg("Secret entered")) : m(msg("Enter this environment’s secret"))
      }
      disabled={props.disabled === true}
      onPress={() =>
        void promptSecret({
          title: props.title,
          message: m(
            msg(
              "Kept only in memory on this device until the change is saved. Never copied to another environment.",
            ),
          ),
          placeholder: m(msg("Signing secret")),
          confirmText: m(msg("Use secret")),
        }).then((value) => {
          const secret = value?.trim();
          if (secret) props.onEntered(secret);
        })
      }
    />
  );
}
