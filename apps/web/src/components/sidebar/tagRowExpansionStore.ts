import { create } from "zustand";

/** Compact tag rows a user opened, by thread key. Memory only: a restart starts compact again. */
export const useTagRowExpansionStore = create<{
  readonly expandedThreadKeys: ReadonlySet<string>;
  readonly toggle: (threadKey: string) => void;
}>((set) => ({
  expandedThreadKeys: new Set(),
  toggle: (threadKey) =>
    set((state) => {
      const next = new Set(state.expandedThreadKeys);
      if (!next.delete(threadKey)) next.add(threadKey);
      return { expandedThreadKeys: next };
    }),
}));
