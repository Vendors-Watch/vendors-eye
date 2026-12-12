let currentClerkIdentity: string | null | undefined;
let currentWorkspaceId: string | null | undefined;
let workspaceRevision = 0;

export type MutationContext = {
  clerkIdentity: string | null | undefined;
  workspaceId: string | null | undefined;
  workspaceRevision: number;
};

export function setCurrentClerkIdentity(identity: string | null | undefined) {
  currentClerkIdentity = identity;
}

export function setCurrentWorkspaceId(workspaceId: string | null | undefined) {
  if (currentWorkspaceId === workspaceId) return;
  currentWorkspaceId = workspaceId;
  workspaceRevision += 1;
}

export function invalidateCurrentWorkspaceMutations() {
  workspaceRevision += 1;
}

export function captureMutationContext(
  clerkIdentity: string | null | undefined,
  workspaceId: string | null | undefined,
): MutationContext {
  return { clerkIdentity, workspaceId, workspaceRevision };
}

export function isCurrentMutationContext(context: MutationContext) {
  return currentClerkIdentity === context.clerkIdentity
    && currentWorkspaceId === context.workspaceId
    && workspaceRevision === context.workspaceRevision;
}

export function isCurrentClerkIdentity(identity: string | null | undefined) {
  return currentClerkIdentity === identity;
}
