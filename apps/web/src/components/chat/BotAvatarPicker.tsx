import { useState, useId } from "react";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { avatarAsset } from "@t3tools/client-runtime/bot-portal";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, UltraBot, UltraBotAvatarDraft } from "@t3tools/contracts";
import { useAssetUrlState } from "~/assets/assetUrls";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";
import "./botPortal.css";

function Option({
  environmentId,
  attachmentId,
  option,
  selected,
  disabled,
  group,
  onChoose,
}: {
  environmentId: EnvironmentId;
  attachmentId: string;
  option: number;
  selected: boolean;
  disabled: boolean;
  group: string;
  onChoose: (option: number) => void;
}) {
  const gt = useGT();
  const asset = useAssetUrlState(environmentId, avatarAsset(attachmentId));
  return (
    <label>
      <input
        type="radio"
        name={group}
        disabled={disabled}
        checked={selected}
        aria-label={gt`Option ${{ option }}`}
        onChange={() => onChoose(option)}
      />
      {asset._tag === "Success" && <img alt="" src={asset.url} />}
    </label>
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
  const command = useAtomCommand(serverEnvironment.botCommand);
  const [selected, setSelected] = useState(draft.selected);
  const [busy, setBusy] = useState(false);
  const group = useId();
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
        toastManager.add({
          type: "error",
          title: gt`Bots`,
          description: String(squashAtomCommandFailure(result)),
        });
    } catch (error) {
      toastManager.add({ type: "error", title: gt`Bots`, description: String(error) });
    }
    setBusy(false);
  };
  return (
    <section data-bot-avatar-picker="" aria-label={gt`Avatar options for ${{ name: bot.name }}`}>
      <header>
        <p>{draft.description}</p>
        <button
          type="button"
          aria-label={gt`Discard avatar options`}
          onClick={() => void update()}
          disabled={busy}
        >
          <XIcon aria-hidden />
        </button>
      </header>
      <div>
        {draft.options.map((attachmentId, index) => (
          <Option
            key={attachmentId}
            environmentId={environmentId}
            attachmentId={attachmentId}
            option={index + 1}
            selected={selected === index + 1}
            disabled={busy}
            onChoose={setSelected}
            group={group}
          />
        ))}
      </div>
      <footer>
        <span>{gt`Or describe a change in chat.`}</span>
        <button type="button" disabled={!selected || busy} onClick={() => void update(selected)}>
          {busy ? gt`Saving…` : gt`Choose`}
        </button>
      </footer>
    </section>
  );
}
