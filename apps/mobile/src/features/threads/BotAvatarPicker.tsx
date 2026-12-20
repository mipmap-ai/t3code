import { useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, UltraBot, UltraBotAvatarDraft } from "@t3tools/contracts";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAvatarImage } from "./BotPortal";

function Option({
  environmentId,
  attachmentId,
  option,
  selected,
  disabled,
  onChoose,
}: {
  environmentId: EnvironmentId;
  attachmentId: string;
  option: number;
  selected: boolean;
  disabled: boolean;
  onChoose: (option: number) => void;
}) {
  const gt = useGT();
  const source = useAvatarImage(environmentId, attachmentId);
  return (
    <Pressable
      accessibilityRole="radio"
      disabled={disabled}
      accessibilityLabel={gt`Option ${{ option }}`}
      accessibilityState={{ checked: selected, disabled }}
      onPress={() => onChoose(option)}
      style={{
        flex: 1,
        aspectRatio: 1,
        borderRadius: 12,
        overflow: "hidden",
        backgroundColor: "#0b1530",
        borderWidth: selected ? 2 : 1,
        borderColor: selected ? "#7affdc" : "#ba9bff44",
      }}
    >
      {source && (
        <Image source={source} contentFit="cover" style={{ width: "100%", height: "100%" }} />
      )}
      <View
        style={{
          position: "absolute",
          left: 5,
          top: 5,
          width: 18,
          height: 18,
          borderRadius: 9,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: 1.5,
          borderColor: selected ? "#7affdc" : "#d1def4",
          backgroundColor: "#0b1530",
        }}
      >
        {selected && (
          <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: "#7affdc" }} />
        )}
      </View>
    </Pressable>
  );
}

/** The four stills an agent proposed in this thread. Choosing or refining happens in chat. */
export function BotAvatarPicker({
  environmentId,
  bot,
  draft,
}: {
  environmentId: EnvironmentId;
  bot: Pick<UltraBot, "id" | "name">;
  draft: UltraBotAvatarDraft;
}) {
  const gt = useGT();
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const [selected, setSelected] = useState(draft.selected);
  const [busy, setBusy] = useState(false);

  const update = async (option?: number) => {
    if (busy) return;
    const change =
      option === undefined
        ? { action: "discard" as const }
        : { action: "apply" as const, option, expectedOptionId: draft.options[option - 1]! };
    setBusy(true);
    try {
      const result = await command({
        environmentId,
        input: {
          type: "avatar",
          id: bot.id,
          change,
        },
      });
      if (result._tag !== "Success")
        Alert.alert(gt`Bot avatar`, String(squashAtomCommandFailure(result)));
    } catch (error) {
      Alert.alert(gt`Bot avatar`, String(error));
    }
    setBusy(false);
  };
  return (
    <View
      accessibilityLabel={gt`Avatar options for ${{ name: bot.name }}`}
      style={{
        gap: 8,
        marginHorizontal: 16,
        marginBottom: 8,
        padding: 12,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: "#77ddff55",
        backgroundColor: "#131d36",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, color: "#e0edff" }}>
          {draft.description}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Discard avatar options`}
          hitSlop={8}
          onPress={() => void update()}
          disabled={busy}
        >
          <Text style={{ fontSize: 15, color: "#b9c8e6" }}>×</Text>
        </Pressable>
      </View>
      <View accessibilityRole="radiogroup" style={{ flexDirection: "row", gap: 8 }}>
        {draft.options.map((attachmentId, index) => (
          <Option
            key={attachmentId}
            environmentId={environmentId}
            attachmentId={attachmentId}
            option={index + 1}
            selected={selected === index + 1}
            disabled={busy}
            onChoose={setSelected}
          />
        ))}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Text
          style={{ flex: 1, fontSize: 12, color: "#b9c8e6" }}
        >{gt`Or describe a change in chat.`}</Text>
        <Pressable
          accessibilityRole="button"
          disabled={!selected || busy}
          onPress={() => void update(selected)}
          style={{
            backgroundColor: selected ? "#7affdc" : "#3a4765",
            borderRadius: 20,
            minHeight: 40,
            paddingHorizontal: 20,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: selected ? "#071a27" : "#cad4e6", fontWeight: "600" }}>
            {busy ? gt`Saving…` : gt`Choose`}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
