import type { AssignableMember } from '@workspace/api-client-react';

export function assignableMemberLabel(member: Pick<AssignableMember, 'displayName' | 'email'>) {
  return member.displayName?.trim() || member.email?.trim() || 'Workspace member';
}
