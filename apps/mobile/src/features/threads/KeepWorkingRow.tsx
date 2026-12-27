import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { keepWorkingDescription } from "@t3tools/client-runtime/state/server";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useAppActive } from "../../lib/appState";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildKeepWorkingSetInput,
  keepWorkingSwitchKey,
  shouldResetKeepWorkingSwitch,
} from "./keepWorkingSwitch";

export function KeepWorkingRow({ environmentId, threadId }: ScopedThreadRef) {
  const gt = useGT();
  const m = useMessages();
  const active = useAppActive();
  const focused = useIsFocused();
  const allowed = useAtomValue(serverEnvironment.setKeepWorking.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    active && focused && allowed
      ? serverEnvironment.keepWorking({ environmentId, input: { threadId } })
      : null,
  );
  const setKeepWorking = useAtomCommand(serverEnvironment.setKeepWorking);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [switchResetCount, setSwitchResetCount] = useState(0);
  if (!allowed || !active || !focused) return null;
  const state = query.isSuccess ? query.data : null;
  const change = async (enabled: boolean) => {
    if (saving || !state) return;
    setSaving(true);
    const result = await setKeepWorking({
      environmentId,
      input: buildKeepWorkingSetInput(threadId, state, enabled),
    });
    setFailed(result._tag === "Failure");
    if (shouldResetKeepWorkingSwitch(state, result)) {
      setSwitchResetCount((count) => count + 1);
    }
    setSaving(false);
  };
  const label = gt`Keep working`;
  const description = state
    ? keepWorkingDescription(state, m)
    : query.error
      ? m(msg("Unavailable"))
      : gt`Checking…`;
  const switchKey = state ? keepWorkingSwitchKey(Platform.OS, state, switchResetCount) : undefined;
  return (
    <View className="ml-4 min-h-[48px] flex-row items-center justify-between gap-2 border-b border-border-subtle py-2 pr-3.5">
      <View className="flex-1 gap-0.5">
        <Text className="text-base text-foreground">{label}</Text>
        <Text className="text-xs text-foreground-muted">{description}</Text>
        {failed && state ? (
          <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
            {gt`Could not update Keep working.`}
          </Text>
        ) : null}
      </View>
      {state ? (
        // Remount iOS UISwitch on confirmed changes or failed toggles so Fabric resets isOn without racing Switch.js's setValue command.
        <ThemedSwitch
          key={switchKey}
          accessibilityLabel={label}
          accessibilityHint={description}
          disabled={saving}
          value={state.enabled}
          onValueChange={(enabled) => void change(enabled)}
        />
      ) : null}
    </View>
  );
}
