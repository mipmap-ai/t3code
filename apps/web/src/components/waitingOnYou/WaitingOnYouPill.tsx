import { useAtomValue } from "@effect/atom-react";
import { part, plural, useGT } from "gt-react";

import { useFeatureEnabled } from "../../featureControls";
import { observeResize } from "../../lib/observeResize";
import { waitingOnYou } from "../../state/waitingOnYou";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toggleWaitingOnYou, useWaitingOnYouOpen } from "./waitingOnYouOpen";

/**
 * How many threads wait on the user; opens the list. The sidebar header has room for the words only
 * when it is wide or has the phone screen to itself.
 */
export function WaitingOnYouPill({
  inSidebar,
  onToggle,
}: {
  readonly inSidebar: boolean;
  readonly onToggle?: (() => void) | undefined;
}) {
  const enabled = useFeatureEnabled("waitingOnYou");
  if (!enabled) return null;
  return <EnabledPill inSidebar={inSidebar} onToggle={onToggle} />;
}

function EnabledPill({
  inSidebar,
  onToggle,
}: {
  readonly inSidebar: boolean;
  readonly onToggle: (() => void) | undefined;
}) {
  const gt = useGT();
  const count = useAtomValue(waitingOnYou.countAtom);
  const open = useWaitingOnYouOpen((state) => state.open);
  if (count === 0 && !open) return null;
  const label =
    count === 0
      ? gt`All clear`
      : gt`${plural(
          { count },
          {
            one: part`${{ count }} waiting on you`,
            other: part`${{ count }} waiting on you`,
          },
        )}`;
  const pill = (
    <SharedTooltipTrigger
      label={label}
      side="bottom"
      render={
        <Button
          size="sm-pill"
          variant={count === 0 ? "outline" : "warning-outline"}
          aria-label={label}
          aria-expanded={open}
          data-waiting-pill=""
          className="[-webkit-app-region:no-drag]"
          onClick={() => {
            onToggle?.();
            toggleWaitingOnYou();
          }}
        >
          {count === 0 ? (
            label
          ) : inSidebar ? (
            <>
              <span className="tabular-nums max-md:hidden @min-[28rem]/sidebar-header:hidden">
                {count}
              </span>
              <span className="md:@max-[28rem]/sidebar-header:hidden">{label}</span>
            </>
          ) : (
            <>
              <span className="tabular-nums md:hidden">{count}</span>
              <span className="max-md:hidden">{label}</span>
            </>
          )}
        </Button>
      }
    />
  );
  return inSidebar ? (
    <div className="me-1 flex">{pill}</div>
  ) : (
    <div className="flex ps-1" ref={reserveTitlebarWidth}>
      {pill}
    </div>
  );
}

// Beside the title bar's fixed controls, the page's own title starts after the pill.
function reserveTitlebarWidth(element: HTMLDivElement) {
  const wrapper = element.closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
  if (wrapper === null) return undefined;
  const stop = observeResize(element, () => {
    wrapper.style.setProperty("--waiting-on-you-width", `${element.offsetWidth}px`);
  });
  return () => {
    stop();
    wrapper.style.removeProperty("--waiting-on-you-width");
  };
}

/** Holds the count's place where the sidebar header measures its smallest width. */
export function WaitingOnYouPillSpace() {
  const enabled = useFeatureEnabled("waitingOnYou");
  const count = useAtomValue(waitingOnYou.countAtom);
  if (!enabled || count === 0) return null;
  return (
    <Button size="sm-pill" variant="warning-outline" render={<span />}>
      {count}
    </Button>
  );
}
