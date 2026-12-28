import { removeCompletionPolicyVariables } from "@t3tools/shared/completionPolicyEnvironment";

function readConfig(env: NodeJS.ProcessEnv) {
  return Object.freeze({
    command: env.T3CODE_COMPLETION_POLICY,
    version: env.T3CODE_COMPLETION_POLICY_VERSION ?? "1",
  });
}

let startupConfig: ReturnType<typeof readConfig> | undefined;

// SDKs, workers and spawners can merge process.env back into an explicit child environment.
// Capture even the disabled state before loading any of them.
export function captureCompletionPolicyConfig(env: NodeJS.ProcessEnv): void {
  startupConfig ??= readConfig(env);
  removeCompletionPolicyVariables(env);
}

export function completionPolicyConfigFor(env: NodeJS.ProcessEnv) {
  return startupConfig ?? readConfig(env);
}
