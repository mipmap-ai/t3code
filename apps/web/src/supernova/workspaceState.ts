import { useLocalStorage } from "../hooks/useLocalStorage";
import { ThreadFilter, WorkspaceMode } from "./workspace.logic";

const MODE_KEY = "t3code:supernova:workspace-mode:v1";
const FILTER_KEY = "t3code:supernova:thread-filter:v1";

export function useWorkspaceMode() {
  return useLocalStorage<WorkspaceMode, WorkspaceMode>(MODE_KEY, "studio", WorkspaceMode);
}

export function useThreadFilter() {
  return useLocalStorage<ThreadFilter, ThreadFilter>(FILTER_KEY, "all", ThreadFilter);
}
