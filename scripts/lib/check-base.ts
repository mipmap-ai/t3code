// This fork's branches start from `ultra`; a diff against `main` lists every fork change.
const FORK_BRANCH = "ultra";

/** The `git for-each-ref` arguments that list each remote's fork branch. */
export const forkBranchQuery = [
  "for-each-ref",
  "--format=%(refname)",
  `refs/remotes/**/${FORK_BRANCH}`,
];

/**
 * The refs a run without an explicit ref may compare against. Every `main` comes first, so it wins
 * a tie, and a remote without the fork branch adds no candidate (nor a name in the error text).
 */
export const defaultBases = (
  remotes: ReadonlyArray<string>,
  forkBranches: ReadonlyArray<string>,
) => {
  const base = (name: string, branch: string) => ({
    ref: `${name}/${branch}`,
    rev: `refs/remotes/${name}/${branch}`,
  });
  return [
    ...remotes.map((name) => base(name, "main")),
    ...remotes
      .map((name) => base(name, FORK_BRANCH))
      .filter(({ rev }) => forkBranches.includes(rev)),
  ];
};
