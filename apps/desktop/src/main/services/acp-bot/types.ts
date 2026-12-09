import type { AcpClient } from '@line-agent/agent-bridge';
import type { Pool } from 'pg';
import type { SystemTextInput, SystemTextResult } from '../agent-line-send-service.js';
import type { OperationalAudit } from '../operational-audit.js';

/** An attachment that a turn lists. `path` is the stored file; null when the file is not ready. */
export interface AcpBotAttachmentInfo {
  name: string | null;
  kind: string;
  mimeType: string | null;
  path: string | null;
  sizeBytes: number | null;
}

export interface AcpBotServiceDeps {
  pool: Pool;
  /** The system send path of the Agent account (AgentLineSendService.sendSystemText). */
  sendText: (input: SystemTextInput) => Promise<SystemTextResult>;
  /** The direct chat of the Primary Admin with the Agent account; null when it does not exist. */
  primaryAdminChat: () => Promise<{ accountId: string; chatId: string } | null>;
  /** The URL of the local MCP HTTP server; null when it does not run. */
  mcpEndpoint: () => string | null;
  /** The stored attachment through the attachment storage service; null when it is unknown. */
  readAttachment: (attachmentId: string) => Promise<AcpBotAttachmentInfo | null>;
  /** Requests the download of an attachment by id (AttachmentService.downloadById). It gives true when the bytes are stored. */
  downloadAttachment?: ((attachmentId: string, signal?: AbortSignal) => Promise<boolean>) | undefined;
  audit?: OperationalAudit | undefined;
  /** The locale of the system prefix of notices (not of bot text). */
  locale?: string;
  onError?: (error: unknown) => void;
  /** Test hook: the ACP client of a process. */
  createClient?: () => AcpClient;
}

/** What a runner needs from the service that owns it. */
export interface AcpRunnerHost {
  readonly deps: AcpBotServiceDeps;
  readonly closing: boolean;
  /** Sends text to the Primary Admin direct chat as `system:acp_bot`. Gives true when the text went out. */
  sendToAdmin(text: string, onMessageSent?: (lineMessageId: string, accountId: string) => Promise<void> | void): Promise<boolean>;
  /** The waiters of the open tool questions, by request id. The service wakes one when the admin answers. */
  readonly permissionWaiters: Map<string, (decision: string) => void>;
}

export type AcpRuntimeState = 'stopped' | 'idle' | 'running' | 'error';
