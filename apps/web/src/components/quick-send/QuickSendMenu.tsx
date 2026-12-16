import type { ClientSettings } from "@t3tools/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PencilIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useComposerMenuProps } from "../chat/composerEventScope";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator } from "../ui/menu";

export interface QuickSend {
  phrases: ClientSettings["quickSendPhrases"];
  send: (phrase: string) => void;
}

export function QuickSendMenu({
  quickSend,
  children,
}: {
  quickSend: QuickSend;
  children: ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const menuProps = useComposerMenuProps();
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const held = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the hold timer if the window loses focus or the send control unmounts.
  useEffect(() => {
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      cancel();
    };
  }, [cancel]);
  const phrases = quickSend.phrases.filter((phrase) => phrase.text.trim());
  return (
    <>
      <span
        ref={anchor}
        className="inline-flex cursor-pointer"
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          held.current = false;
          cancel();
          timer.current = window.setTimeout(() => {
            held.current = true;
            setOpen(true);
          }, 400);
        }}
        onPointerUp={cancel}
        onPointerLeave={cancel}
        onPointerCancel={cancel}
        onClickCapture={(event) => {
          // Releasing a long press still produces a click on the submit button.
          if (held.current && event.detail !== 0) {
            event.preventDefault();
            event.stopPropagation();
            held.current = false;
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          cancel();
          setOpen(true);
        }}
      >
        {children}
      </span>
      <Menu open={open} onOpenChange={setOpen}>
        <MenuPopup {...menuProps} anchor={anchor} side="top" align="end" sideOffset={8}>
          <MenuGroup>
            <MenuGroupLabel>{gt`Quick send`}</MenuGroupLabel>
            {phrases.map(({ id, text }) => (
              <MenuItem key={id} onClick={() => quickSend.send(text)}>
                <span className="max-w-xs whitespace-pre-wrap wrap-anywhere">{text}</span>
              </MenuItem>
            ))}
            {phrases.length === 0 && <MenuItem disabled>{gt`No phrases yet`}</MenuItem>}
          </MenuGroup>
          <MenuSeparator />
          <MenuItem
            onClick={() =>
              void navigate({
                to: "/settings/chat",
                hash: "quick-send",
                state: { settingsTargetHighlight: true },
              })
            }
          >
            <PencilIcon />
            {gt`Edit phrases…`}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
}
