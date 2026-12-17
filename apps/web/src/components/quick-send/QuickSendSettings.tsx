import type { ClientSettings } from "@t3tools/contracts/settings";
import { randomUUID } from "~/lib/utils";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, PlusIcon, XIcon } from "lucide-react";
import { useRef } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function QuickSendSettings({
  phrases,
  onChange,
}: {
  phrases: ClientSettings["quickSendPhrases"];
  onChange: (phrases: ClientSettings["quickSendPhrases"]) => void;
}) {
  const gt = useGT();
  const focusNew = useRef(false);
  const move = (index: number, offset: number) => {
    const next = [...phrases];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    onChange(next);
  };
  return (
    <div className="flex flex-col items-start gap-2 pt-2 pb-3">
      {phrases.map((phrase, index) => (
        <div key={phrase.id} className="flex w-full items-center gap-1">
          <Input
            size="sm"
            value={phrase.text}
            placeholder={gt`Type a phrase`}
            aria-label={gt`Phrase ${{ number: index + 1 }}`}
            ref={(node) => {
              if (node && focusNew.current && index === phrases.length - 1) {
                focusNew.current = false;
                node.focus();
              }
            }}
            onChange={(event) =>
              onChange(phrases.with(index, { ...phrase, text: event.target.value }))
            }
          />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Move phrase up`}
            disabled={index === 0}
            onClick={() => move(index, -1)}
          >
            <ChevronUpIcon />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Move phrase down`}
            disabled={index === phrases.length - 1}
            onClick={() => move(index, 1)}
          >
            <ChevronDownIcon />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Remove phrase`}
            onClick={() => onChange(phrases.toSpliced(index, 1))}
          >
            <XIcon />
          </Button>
        </div>
      ))}
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          focusNew.current = true;
          onChange([...phrases, { id: randomUUID(), text: "" }]);
        }}
      >
        <PlusIcon />
        {gt`Add phrase`}
      </Button>
    </div>
  );
}
