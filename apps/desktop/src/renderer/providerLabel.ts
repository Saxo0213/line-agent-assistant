import type { AgentProvider } from '@line-agent/contracts';

/** Providers shown in every selector, in display order. */
export const PROVIDER_OPTIONS: readonly AgentProvider[] = ['claude', 'codex', 'agy'];

/** Display name of an Agent provider. Every renderer label uses this function. */
export function providerLabel(provider: AgentProvider): 'Claude' | 'Codex' | 'AGY' {
  return provider === 'codex' ? 'Codex' : provider === 'agy' ? 'AGY' : 'Claude';
}
