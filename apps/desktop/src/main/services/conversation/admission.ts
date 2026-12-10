import type { AgentProvider } from '@line-agent/contracts';
import type { TurnJobDecision } from '@line-agent/database';
import type { WorkspaceInspection } from '../workspace-authority.js';

type AgentAdmissionAuthorization = NonNullable<TurnJobDecision['authorization']>;

/**
 * The job decision of a prompt, from the workspace check. The ingest path and the Turn admission build the decision here,
 * so both give the same result: a workspace that is available gives an eligible decision, any other state gives a workspace failure.
 */
export function promptDecision(workspace: WorkspaceInspection, input: {
  provider: AgentProvider; prompt: string; authorization?: AgentAdmissionAuthorization | undefined; primaryAdminSenderId?: string | undefined;
  /** The provider came from a one-off `/agent <provider> <text>` prefix. */
  providerPinned?: boolean | undefined;
}): TurnJobDecision {
  const authorization = input.authorization ? { authorization: input.authorization } : {};
  const primaryAdminAdmission = input.primaryAdminSenderId ? { primaryAdminSenderId: input.primaryAdminSenderId } : {};
  const pinned = input.providerPinned === true ? { providerPinned: true as const } : {};
  if (workspace.status === 'available') {
    return { eligible: true, provider: input.provider, prompt: input.prompt, workspacePath: workspace.path, ...authorization, ...primaryAdminAdmission, ...pinned };
  }
  return { eligible: false, ...authorization, ...pinned,
    workspaceFailure: { provider: input.provider, prompt: input.prompt, workspacePath: workspace.configuredPath, code: 'INVALID_WORKSPACE', reason: workspace.reason },
    ...primaryAdminAdmission };
}

/** The friend grant of a sender that is not the Primary Admin. The Primary Admin needs no grant. */
export function grantAuthorization(primaryAdmin: boolean, grant: { grantId: string; version: number } | null): AgentAdmissionAuthorization | undefined {
  return !primaryAdmin && grant ? { directGrantId: grant.grantId, directGrantVersion: grant.version } : undefined;
}
