import type { AgentProvider } from '@line-agent/contracts';
import type { HealthService } from './services/health-service.js';

/**
 * Records the install state of AGY in the provider status. No AGY process starts and no login is read.
 * An installed AGY stays `unknown`: its login shows in a run (AUTH_REQUIRED), not here.
 */
export async function applyAgyInstallStatus(health: HealthService,
  agent: { health?: (provider: AgentProvider) => Promise<{ installed: boolean }> }): Promise<void> {
  try {
    const installed = (await agent.health?.('agy'))?.installed;
    if (installed === undefined) return;
    health.setProviderAuthStatus('agy', installed
      ? { status: 'unknown', detail: 'AGY 已安裝；登入狀態會在執行時確認。' }
      : { status: 'not_installed', detail: '尚未安裝 AGY（Antigravity CLI）。' });
  } catch { /* The status stays as it was. */ }
}
