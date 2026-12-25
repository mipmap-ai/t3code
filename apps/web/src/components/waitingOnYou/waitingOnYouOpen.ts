import { create } from "zustand";

/** Whether the "Waiting on you" list is on screen. Not stored: a reload starts with it closed. */
export const useWaitingOnYouOpen = create<{ readonly open: boolean }>(() => ({ open: false }));

export const setWaitingOnYouOpen = (open: boolean) => useWaitingOnYouOpen.setState({ open });

export const toggleWaitingOnYou = () =>
  useWaitingOnYouOpen.setState((state) => ({ open: !state.open }));
