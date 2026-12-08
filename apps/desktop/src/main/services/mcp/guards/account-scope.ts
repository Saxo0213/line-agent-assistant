import type { AgentScheduleDelivery, AgentScheduleTarget } from '@line-agent/contracts';
import { McpDomainError } from '@line-agent/database';

/** The external client may name only the LINE accounts of its authorized scope. */
export function requireAuthorizedAccount(authorizedAccountIds: readonly string[], accountId: string): void {
  if (!authorizedAccountIds.includes(accountId)) throw new McpDomainError('SCOPE_DENIED', 'The external MCP client is not authorized for this LINE account.');
}

/** True when a schedule target or the delivery target names an account outside the authorized scope. */
export function scheduleTargetsOutsideScope(
  authorizedAccountIds: readonly string[],
  targets: readonly AgentScheduleTarget[],
  delivery: AgentScheduleDelivery,
): boolean {
  const referencedAccounts = [...new Set([...targets.map((target) => target.accountId), ...(delivery.mode === 'line_target' ? [delivery.target.accountId] : [])])];
  // A role reference (role:AGENT) is checked against the scope by the schedule service after it resolves the reference.
  return referencedAccounts.some((accountId) => !accountId.startsWith('role:') && !authorizedAccountIds.includes(accountId));
}
