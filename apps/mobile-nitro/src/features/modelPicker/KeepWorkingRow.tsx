import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { keepWorkingDescription } from "@t3tools/client-runtime/state/server";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SwitchGlyph } from "../settings/controls.tsx";

export function KeepWorkingRow({ environmentId, threadId }: ScopedThreadRef) {
  const m = useMessages();
  const theme = useTheme();
  const allowed = useAtomValue(serverEnvironment.setKeepWorking.permissionAtom(environmentId));
  const query = useAtomValue(serverEnvironment.keepWorking({ environmentId, input: { threadId } }));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const enabled = query._tag === "Success" && query.value.enabled;
  const disabled = !allowed || saving || query._tag !== "Success";

  const toggle = async () => {
    if (disabled) return;
    setSaving(true);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.setKeepWorking, {
      environmentId,
      input: { threadId, enabled: !enabled },
    });
    setFailed(result._tag === "Failure");
    setSaving(false);
  };
  return (
    <Pressable
      disabled={disabled}
      onPress={() => void toggle()}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 48,
        paddingHorizontal: 16,
        paddingVertical: 8,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.foreground}>
          {m(msg("Keep working"))}
        </Text>
        {query._tag === "Success" ? (
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {keepWorkingDescription(query.value, m)}
          </Text>
        ) : null}
        {failed || query._tag === "Failure" ? (
          <Text fontSize={12} color={theme.warningForeground} numberOfLines={0}>
            {m(msg("Could not update Keep working."))}
          </Text>
        ) : null}
      </View>
      <SwitchGlyph classic on={enabled} disabled={disabled} />
    </Pressable>
  );
}
