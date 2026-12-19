import { useLocalStorage } from "../hooks/useLocalStorage";
import { ThreadFilter } from "./workspace.logic";

const FILTER_KEY = "t3code:supernova:thread-filter:v1";

export function useThreadFilter() {
  return useLocalStorage<ThreadFilter, ThreadFilter>(FILTER_KEY, "all", ThreadFilter);
}
