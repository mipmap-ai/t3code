export function isCompletionPolicyVariable(name: string): boolean {
  const key = name.toUpperCase();
  return key === "T3CODE_COMPLETION_POLICY" || key === "T3CODE_COMPLETION_POLICY_VERSION";
}

export function removeCompletionPolicyVariables(env: Record<string, unknown>): void {
  for (const name of Object.keys(env)) {
    if (isCompletionPolicyVariable(name)) delete env[name];
  }
}
