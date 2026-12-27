import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { keepWorkingDescription } from "@t3tools/client-runtime/state/server";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";

export function KeepWorkingRow({ environmentId, threadId }: ScopedThreadRef) {
  const m = useMessages();
  const theme = useTheme();
  const allowed = useAtomValue(serverEnvironment.setKeepWorking.permissionAtom(environmentId));
  const query = useAtomValue(serverEnvironment.keepWorking({ environmentId, input: { threadId } }));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const state = query._tag === "Success" ? query.value : null;
  const disabled = !allowed || saving || !state;

  const toggle = async () => {
    if (disabled || !state) return;
    const enabled = !state.enabled;
    setSaving(true);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.setKeepWorking, {
      environmentId,
      input: {
        threadId,
        enabled,
        ...(enabled && state.revision !== undefined ? { expectedRevision: state.revision } : {}),
      },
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
        <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
          {state
            ? keepWorkingDescription(state, m)
            : query._tag === "Failure"
              ? m(msg("Unavailable"))
              : m(msg("Checking…"))}
        </Text>
        {failed && state ? (
          <Text fontSize={12} color={theme.warningForeground} numberOfLines={0}>
            {m(msg("Could not update Keep working."))}
          </Text>
        ) : null}
      </View>
      {state ? (
        <Switch
          inRow
          value={state.enabled}
          disabled={!allowed}
          saving={saving}
          trackColor={theme.online}
          accessibilityTitle={m(msg("Keep working"))}
          onChange={toggle}
        />
      ) : null}
    </Pressable>
  );
}
