export { captureWorkspace, type CapturedWorkspace, type CaptureWorkspaceOptions } from "./capture";
export { execGit, type GitExecOptions, type GitExecResult } from "./exec";
export {
  computeWorkspaceFingerprint,
  inspectRepo,
  listUntrackedPaths,
  resolveDefaultOriginBranch,
  type GitRepoInspection,
} from "./inspect";
export {
  leaseFilePath,
  mutateSessionLease,
  readLeaseStore,
  returnedLeaseIds,
  readSessionLease,
} from "./lease-store";
export {
  materializeWorkspace,
  type MaterializedWorkspace,
  type MaterializeWorkspaceOptions,
} from "./materialize";
export { addDetachedWorktree, removeUnusedWorktree, worktreeWithBranch } from "./worktree";
