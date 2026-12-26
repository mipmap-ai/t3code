import type {
  ModelRoutingHarnessProfile,
  ModelRoutingHarnessProfileVersion,
} from "@t3tools/contracts/modelRouting";

const HARNESS_PROFILES: ReadonlyMap<string, ModelRoutingHarnessProfile> = new Map<
  ModelRoutingHarnessProfileVersion,
  ModelRoutingHarnessProfile
>([
  [
    "claudeAgent:v1",
    {
      harnessProfileVersion: "claudeAgent:v1",
      driverKind: "claudeAgent",
      toolset: [
        "Bash",
        "Read",
        "Edit",
        "Write",
        "Glob",
        "Grep",
        "WebFetch",
        "WebSearch",
        "Agent",
        "MCP",
      ],
      structuredOutputContract: {
        supported: true,
        mechanism: "t3_submit_output JSON Schema enforcement with structured output validation",
      },
      subagentPinningContract: {
        supported: true,
        rule: "Pin ANTHROPIC_DEFAULT_SONNET_MODEL / CLAUDE_CODE_SUBAGENT_MODEL and effort/options to the assigned route and refuse Agent-tool model overrides.",
      },
      smallFastPinningContract: {
        supported: true,
        rule: "Pin ANTHROPIC_DEFAULT_HAIKU_MODEL / ANTHROPIC_SMALL_FAST_MODEL to the assigned route's provider model with the assigned effort/options; any other small-fast request must be an auxiliaryAllowlist helper within the assigned family.",
      },
      auxiliaryAllowlist: ["claude-haiku-5-5", "claude-haiku-4-5"],
      evidenceComplete: true,
    },
  ],
  [
    "codex:v1",
    {
      harnessProfileVersion: "codex:v1",
      driverKind: "codex",
      toolset: ["shell", "apply_patch", "view_image", "web_search", "MCP"],
      structuredOutputContract: {
        supported: true,
        mechanism: "Codex outputSchema / t3_submit_output JSON Schema enforcement",
      },
      subagentPinningContract: {
        supported: false,
        rule: "Codex driver exposes no subagent or small-fast model pinning mechanism.",
      },
      smallFastPinningContract: {
        supported: false,
        rule: "Codex driver exposes no small-fast model or options pinning mechanism.",
      },
      auxiliaryAllowlist: [],
      evidenceComplete: true,
    },
  ],
  [
    "antigravity:v1",
    {
      harnessProfileVersion: "antigravity:v1",
      driverKind: "antigravity",
      toolset: ["run_command", "read_file", "edit_file", "write_file", "search_web", "MCP"],
      structuredOutputContract: {
        supported: false,
        mechanism: "Structured output verification pending ACP driver support.",
      },
      subagentPinningContract: {
        supported: false,
        rule: "Antigravity ACP driver exposes no subagent or small-fast model pinning mechanism.",
      },
      smallFastPinningContract: {
        supported: false,
        rule: "Antigravity ACP driver exposes no small-fast model or options pinning mechanism.",
      },
      auxiliaryAllowlist: [],
      evidenceComplete: true,
    },
  ],
]);

export function lookupHarnessProfile(version: string): ModelRoutingHarnessProfile | undefined {
  return HARNESS_PROFILES.get(version);
}

export function listHarnessProfiles(): ReadonlyArray<ModelRoutingHarnessProfile> {
  return [...HARNESS_PROFILES.values()];
}

/** The current harness profile a driver's turns run under. */
export function harnessProfileVersionFor(driverKind: string): string {
  return `${driverKind}:v1`;
}
