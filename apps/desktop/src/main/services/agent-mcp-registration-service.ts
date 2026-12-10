import { randomUUID } from 'node:crypto';
import type { AgentMcpServerOverview, SaveMcpServerToolInput } from '@line-agent/contracts';
import type { AgentExtensionsRepository, AgentMcpBindOutcome, AgentMcpConfirmOutcome, AgentMcpRequestChat, DeletedOAuthServer } from '@line-agent/database';
import { EXTENSION_COMMAND_PRINCIPAL, type SystemTextInput, type SystemTextResult } from './agent-line-send-service.js';
import { systemPrefixed } from './line-prompts.js';

/** The LINE texts of the notice to the Primary Admin and of the reply to `/擴充 確認`. */
export const MCP_REGISTRATION_TEXT = {
  /** The 1:1 notice after the Agent saved a server: the full definition (key names only), the keys to fill and the confirmation command. */
  notice: (server: AgentMcpServerOverview, created: boolean): string => {
    const lines = [`MCP 擴充待確認（${created ? '新增' : '修改'}）`, `名稱：${server.name}`, `類型：${server.transport}`];
    if (server.transport === 'stdio') lines.push(`指令：${server.command ?? ''}`, `args：${JSON.stringify(server.args)}`);
    else lines.push(`網址：${server.url ?? ''}`);
    const list = (keys: readonly string[]): string => keys.length > 0 ? keys.join('、') : '無';
    lines.push(server.transport === 'stdio' ? `環境變數：${list(server.envKeys)}` : `標頭：${list(server.headerKeys)}`, `適用：${server.providers.join('、')}`);
    if (server.keysToFill.length > 0) {
      lines.push(`需填密鑰：${server.keysToFill.join('、')}`, '請到設定頁 → 助理 → Agent 擴充工具填入這些密鑰，再確認。');
    }
    if (server.auth === 'oauth') {
      // The login is the confirmation. The message holds no authorization link: the login starts only from the Settings button.
      lines.push('驗證：OAuth', '請到設定頁 → 助理 → Agent 擴充工具，按該伺服器的「登入」；登入成功即視同確認。', '登入前不會載入或啟動。');
      return lines.join('\n');
    }
    lines.push('確認前不會載入或啟動。', `確認：/擴充 確認 ${server.name}`);
    return lines.join('\n');
  },
  /** The 1:1 notice when an `oauth` server has no token or its refresh failed. One notice for each problem, not one for each job. */
  loginRequired: (name: string): string => `MCP 擴充「${name}」需要登入。請到設定頁 → 助理 → Agent 擴充工具，按該伺服器的「登入」。登入前不會載入。`,
  needsLogin: (name: string) => `擴充「${name}」使用 OAuth，請到設定頁 → 助理 → Agent 擴充工具按「登入」；登入成功即視同確認。`,
  notFound: (name: string) => `找不到擴充「${name}」。`,
  notAwaiting: (name: string) => `擴充「${name}」不在待確認狀態。`,
  needsSecrets: (name: string, keys: readonly string[]) => `擴充「${name}」還有密鑰未填：${keys.join('、')}。請到設定頁 → 助理 → Agent 擴充工具填入後再確認。`,
  changed: (name: string) => `擴充「${name}」在確認前被修改，請重新檢查後再確認。`,
  confirmed: (name: string) => `已確認擴充「${name}」，已啟用。`,
  error: '處理擴充確認失敗，請稍後再試。',
} as const;

export interface AgentMcpRegistrationServiceOptions {
  repository: AgentExtensionsRepository;
  sendSystemText(input: SystemTextInput): Promise<SystemTextResult>;
  /** The direct chat of the Primary Admin with the Agent account now, or null. */
  primaryAdminChat(): Promise<{ accountId: string; chatId: string } | null>;
  /** Called after every change: publishes `agentExtensionsChanged` and tells the Agent service that the policy changed. */
  onChanged(): void;
  /** Gets the login state of a deleted `oauth` server, so the refresh token can be revoked (best effort). */
  onOAuthDeleted?(deleted: DeletedOAuthServer): void;
  /** The app locale of the system prefix of the notice (default en). */
  locale?: string;
  onError?(error: unknown): void;
}

/**
 * Main-side owner of the Agent registration of MCP servers: the four Agent tools (McpExtensionAccess) and `/擴充 確認`.
 * It writes through AgentExtensionsRepository; a saved server stays disabled until the Primary Admin confirms it. It never starts a process.
 */
export class AgentMcpRegistrationService {
  constructor(private readonly options: AgentMcpRegistrationServiceOptions) {}

  list(): Promise<AgentMcpServerOverview[]> { return this.options.repository.listOverview(); }

  private async overview(name: string): Promise<AgentMcpServerOverview> {
    const found = (await this.list()).find((server) => server.name === name);
    if (!found) throw new Error('The saved MCP server is missing.');
    return found;
  }

  /** Saves the server (disabled, waiting for confirmation) and sends the notice. `notified` is true when the notice went to LINE. */
  async save(input: SaveMcpServerToolInput, actor: string, chat: AgentMcpRequestChat | null):
    Promise<{ server: AgentMcpServerOverview; created: boolean; binding: AgentMcpBindOutcome; notified: boolean }> {
    const saved = await this.options.repository.saveFromAgent(input, actor, chat);
    this.options.onChanged();
    const server = await this.overview(saved.server.name);
    return { server, created: saved.created, binding: saved.binding, notified: await this.sendNotice(server, saved.created) };
  }

  async delete(name: string, actor: string, chat: AgentMcpRequestChat | null): Promise<boolean> {
    const deleted = await this.options.repository.deleteByName(name, actor, chat, this.options.onOAuthDeleted);
    if (deleted) this.options.onChanged();
    return deleted;
  }

  async setEnabled(name: string, enabled: boolean, actor: string, chat: AgentMcpRequestChat | null): Promise<AgentMcpServerOverview> {
    await this.options.repository.setEnabledByName(name, enabled, actor, chat);
    this.options.onChanged();
    return this.overview(name);
  }

  /** `/擴充 確認 <名稱>` (the caller has checked the sender). Returns the reply text. An error goes to `onError` and gets a fixed text. */
  async confirmByCommand(name: string, actor: string): Promise<string> {
    try {
      const result: AgentMcpConfirmOutcome = await this.options.repository.confirm({ name }, actor);
      switch (result.outcome) {
        case 'not_found': return MCP_REGISTRATION_TEXT.notFound(name);
        case 'not_awaiting': return MCP_REGISTRATION_TEXT.notAwaiting(result.name);
        case 'needs_secrets': return MCP_REGISTRATION_TEXT.needsSecrets(result.name, result.keys);
        case 'needs_login': return MCP_REGISTRATION_TEXT.needsLogin(result.name);
        case 'changed': return MCP_REGISTRATION_TEXT.changed(result.name);
        case 'confirmed': this.options.onChanged(); return MCP_REGISTRATION_TEXT.confirmed(result.server.name);
      }
    } catch (error) {
      this.options.onError?.(error);
      return MCP_REGISTRATION_TEXT.error;
    }
  }

  /** Sends the notice to the Primary Admin through the system reply path. A failure leaves the saved server as it is. */
  private sendNotice(server: AgentMcpServerOverview, created: boolean): Promise<boolean> {
    return this.sendToPrimaryAdmin(MCP_REGISTRATION_TEXT.notice(server, created));
  }

  /** The 1:1 notice that an `oauth` server needs a login (no token, or the refresh failed). The caller sends it once for each problem. */
  async notifyLoginRequired(name: string): Promise<void> { await this.sendToPrimaryAdmin(MCP_REGISTRATION_TEXT.loginRequired(name)); }

  private async sendToPrimaryAdmin(text: string): Promise<boolean> {
    try {
      const admin = await this.options.primaryAdminChat();
      if (!admin) return false;
      const result = await this.options.sendSystemText({
        runId: randomUUID(), principalId: EXTENSION_COMMAND_PRINCIPAL,
        target: { accountId: admin.accountId, chatType: 'direct', chatId: admin.chatId },
        text: systemPrefixed(this.options.locale ?? 'en', text),
      });
      return result.status === 'sent';
    } catch (error) { this.options.onError?.(error); return false; }
  }
}
