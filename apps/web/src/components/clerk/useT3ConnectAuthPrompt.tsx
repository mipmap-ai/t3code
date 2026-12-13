import { useClerk } from "@clerk/react";

import { isElectron } from "../../env";
import { resolveClerkSignInProps } from "./authRedirect";
import { retryClerkLoad } from "./clerkLoadFailure";

export function useT3ConnectAuthPrompt() {
  const clerk = useClerk();
  const openAuthPrompt = () => {
    if (clerk.status === "error") {
      retryClerkLoad();
      return;
    }
    const props = resolveClerkSignInProps(window.location.href, isElectron);
    clerk.openSignIn(
      isElectron && window.location.protocol === "t3code:"
        ? {
            ...props,
            appearance: { elements: { socialButtonsRoot: "hidden", dividerRow: "hidden" } },
          }
        : props,
    );
  };
  return { openAuthPrompt };
}
