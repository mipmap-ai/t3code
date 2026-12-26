import type { ScopedThreadRef } from "@t3tools/contracts/environment";

interface RootStack {
  readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object | undefined }>;
}

/** The list covers the screen, so the thread the user came from is the route right below it. */
export function isThreadBelowList(state: RootStack | undefined, ref: ScopedThreadRef): boolean {
  const list = state?.routes.findLastIndex(({ name }) => name === "WaitingOnYou") ?? -1;
  const below = state?.routes[list - 1];
  if (below?.name !== "Thread") return false;
  const params = below.params as ReactNavigation.RootParamList["Thread"] | undefined;
  return params?.environmentId === ref.environmentId && params.threadId === ref.threadId;
}
