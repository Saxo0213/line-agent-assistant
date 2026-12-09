import { z } from 'zod';

/** ACP external bot (docs/architecture/acp-bots.md). Contracts only: the service, the ACP client and the UI use these schemas. */

export const ACP_BOT_NAME_MAX_CHARS = 24;
export const ACP_BOT_DESCRIPTION_MAX_CHARS = 200;
export const ACP_BOT_IDLE_MINUTES = { min: 1, max: 240, default: 30 } as const;
export const ACP_BOT_TURN_TIMEOUT_MINUTES = { min: 1, max: 120, default: 30 } as const;
export const ACP_BOT_ARGS_MAX = 64;
export const ACP_BOT_ARG_MAX_CHARS = 1024;
export const ACP_BOT_PATH_MAX_CHARS = 1024;
export const ACP_BOT_TOOL_SCOPES_MAX = 64;
export const ACP_BOT_TOOL_SCOPE_MAX_CHARS = 128;

/** A name has 1 to 24 characters (code points), no white space and no half-width or full-width @. The stored form is NFC. */
export const AcpBotNameSchema = z.string()
  .transform((value) => value.normalize('NFC'))
  .refine((value) => {
    const length = Array.from(value).length;
    return length >= 1 && length <= ACP_BOT_NAME_MAX_CHARS;
  }, `Bot name must have 1 to ${ACP_BOT_NAME_MAX_CHARS} characters.`)
  .refine((value) => !/[\s@＠ 　]/u.test(value), 'Bot name cannot contain white space or @.');

/** The key of the name rule: NFC, then lower case. Two names with the same key are the same name. */
export const acpBotNameKey = (name: string): string => name.normalize('NFC').toLowerCase();

/** An absolute path of Windows (drive or UNC) or POSIX form. Main checks that it exists. */
const AbsolutePathSchema = z.string().min(1).max(ACP_BOT_PATH_MAX_CHARS).regex(/^([A-Za-z]:[\\/]|\\\\|\/)/, 'Path must be absolute.');

/** `command` is an absolute path to an .exe file. .cmd and .bat are refused: an npm adapter registers as node.exe plus the script path in `args`. */
const CommandPathSchema = AbsolutePathSchema.refine((value) => /\.exe$/i.test(value), 'Command must be an absolute path to an .exe file (.cmd and .bat are not allowed; use node.exe with the script path in args).');

export const AcpPermissionKindSchema = z.enum(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other']);
export type AcpPermissionKind = z.infer<typeof AcpPermissionKindSchema>;
export const ACP_PERMISSION_KINDS = AcpPermissionKindSchema.options;

export const AcpPermissionDecisionSchema = z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always', 'cancelled']);
export type AcpPermissionDecision = z.infer<typeof AcpPermissionDecisionSchema>;
/** The decisions that the Primary Admin can give by a quote reply. `cancelled` comes from the system only. */
export const AcpAdminPermissionDecisionSchema = z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']);
export type AcpAdminPermissionDecision = z.infer<typeof AcpAdminPermissionDecisionSchema>;

export const AcpPermissionOptionSchema = z.strictObject({
  optionId: z.string().min(1).max(256),
  name: z.string().max(500),
  kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']),
});
export type AcpPermissionOption = z.infer<typeof AcpPermissionOptionSchema>;

export const AcpBotApprovalSchema = z.enum(['approved', 'pending', 'rejected']);
export type AcpBotApproval = z.infer<typeof AcpBotApprovalSchema>;

export const AcpTurnStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']);
export type AcpTurnStatus = z.infer<typeof AcpTurnStatusSchema>;
export const AcpStopReasonSchema = z.enum(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
export type AcpStopReason = z.infer<typeof AcpStopReasonSchema>;

export const ACP_BOT_ERROR_CODES = ['ACP_SPAWN_FAILED', 'ACP_PROTOCOL_ERROR', 'ACP_AUTH_REQUIRED', 'ACP_TURN_TIMEOUT', 'ACP_PROCESS_EXITED', 'ACP_CANCELLED'] as const;
export type AcpBotErrorCode = (typeof ACP_BOT_ERROR_CODES)[number];
/** An error code, with the code of the agent as suffix (`ACP_PROTOCOL_ERROR:-32602`). */
export const AcpTurnErrorCodeSchema = z.string().max(100)
  .regex(new RegExp(`^(${ACP_BOT_ERROR_CODES.join('|')})(:[A-Za-z0-9_.-]{1,64})?$`));

// A bot token never includes the two registration tools: the token-less local client calls them (docs/architecture/acp-bots.md, Bot 自行登錄).
const ToolScopesSchema = z.array(z.string().min(1).max(ACP_BOT_TOOL_SCOPE_MAX_CHARS)).max(ACP_BOT_TOOL_SCOPES_MAX)
  .refine((items) => !items.some((item) => isAcpBotToolName(item)), 'The registration tools cannot be in the tool scopes of a bot.');
const PermissionAllowSchema = z.array(AcpPermissionKindSchema).max(ACP_PERMISSION_KINDS.length)
  .refine((items) => new Set(items).size === items.length, 'Permission kinds cannot repeat.');
const DescriptionSchema = z.string().refine((value) => {
  const length = Array.from(value).length;
  return length >= 1 && length <= ACP_BOT_DESCRIPTION_MAX_CHARS;
}, `Description must have 1 to ${ACP_BOT_DESCRIPTION_MAX_CHARS} characters.`);

/** The content that a bot registration holds. Manual and MCP registration use the same fields. */
export const AcpBotContentSchema = z.strictObject({
  name: AcpBotNameSchema,
  command: CommandPathSchema,
  args: z.array(z.string().min(1).max(ACP_BOT_ARG_MAX_CHARS)).max(ACP_BOT_ARGS_MAX).default([]),
  cwd: AbsolutePathSchema,
  mcpToolScopes: ToolScopesSchema.default([]),
  permissionAllow: PermissionAllowSchema.default([]),
});
export type AcpBotContent = z.infer<typeof AcpBotContentSchema>;

/** Registration by a bot (MCP tool register_acp_bot). The bot cannot set enabled or the minutes. */
export const RegisterAcpBotInputSchema = AcpBotContentSchema.extend({ description: DescriptionSchema.optional() });
export type RegisterAcpBotInput = z.infer<typeof RegisterAcpBotInputSchema>;

/** Manual registration or edit in the settings page. `botId` absent: add a bot (approved). `botId` present: change that bot. */
export const AcpBotSaveInputSchema = AcpBotContentSchema.extend({
  botId: z.uuid().optional(),
  description: DescriptionSchema.nullable().optional(),
  idleMinutes: z.number().int().min(ACP_BOT_IDLE_MINUTES.min).max(ACP_BOT_IDLE_MINUTES.max).default(ACP_BOT_IDLE_MINUTES.default),
  turnTimeoutMinutes: z.number().int().min(ACP_BOT_TURN_TIMEOUT_MINUTES.min).max(ACP_BOT_TURN_TIMEOUT_MINUTES.max).default(ACP_BOT_TURN_TIMEOUT_MINUTES.default),
  enabled: z.boolean(),
});
export type AcpBotSaveInput = z.infer<typeof AcpBotSaveInputSchema>;

/** A pending change request of an approved bot. */
export const AcpBotPendingChangeSchema = AcpBotContentSchema.extend({ description: DescriptionSchema.nullable() });
export type AcpBotPendingChange = z.infer<typeof AcpBotPendingChangeSchema>;

export const AcpBotRecordSchema = z.strictObject({
  botId: z.uuid(),
  name: z.string().min(1),
  description: z.string().nullable(),
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().min(1),
  mcpToolScopes: z.array(z.string()),
  permissionAllow: z.array(AcpPermissionKindSchema),
  idleMinutes: z.number().int(),
  turnTimeoutMinutes: z.number().int(),
  enabled: z.boolean(),
  approval: AcpBotApprovalSchema,
  registeredBy: z.string().nullable(),
  pendingChange: AcpBotPendingChangeSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type AcpBotRecord = z.infer<typeof AcpBotRecordSchema>;

export const AcpBotRuntimeStateSchema = z.enum(['stopped', 'idle', 'running', 'error']);
export type AcpBotRuntimeState = z.infer<typeof AcpBotRuntimeStateSchema>;

/** What the settings page and `/bot` show: the record and the state of the process. */
export const AcpBotListItemSchema = AcpBotRecordSchema.extend({
  runtime: z.strictObject({
    state: AcpBotRuntimeStateSchema,
    errorCode: z.string().nullable(),
    queuedTurns: z.number().int().nonnegative(),
    openPermissionRequests: z.number().int().nonnegative(),
  }),
});
export type AcpBotListItem = z.infer<typeof AcpBotListItemSchema>;

export const AcpBotTestInfoSchema = z.strictObject({
  agentName: z.string().nullable(),
  agentVersion: z.string().nullable(),
  loadSession: z.boolean(),
  imageSupported: z.boolean(),
  authMethods: z.array(z.strictObject({ id: z.string(), name: z.string().nullable() })),
});
export type AcpBotTestInfo = z.infer<typeof AcpBotTestInfoSchema>;

/** IPC requests. The shared `requestId` is added in ipc.ts. */
export const AcpBotListRequestSchema = z.strictObject({});
export const AcpBotSaveRequestSchema = z.strictObject({ bot: AcpBotSaveInputSchema });
export const AcpBotDeleteRequestSchema = z.strictObject({ botId: z.uuid() });
/** Runs `initialize` only, with the given command (the form need not be saved). */
export const AcpBotTestRequestSchema = z.strictObject({
  command: CommandPathSchema,
  args: z.array(z.string().min(1).max(ACP_BOT_ARG_MAX_CHARS)).max(ACP_BOT_ARGS_MAX).default([]),
  cwd: AbsolutePathSchema,
});
export const AcpBotStopRequestSchema = z.strictObject({ botId: z.uuid() });
export const AcpBotApproveRequestSchema = z.strictObject({ botId: z.uuid() });
export const AcpBotRejectRequestSchema = z.strictObject({ botId: z.uuid() });

/** IPC results (without `type`, `requestId` and `ok`). */
export const AcpBotListResultSchema = z.strictObject({ bots: z.array(AcpBotListItemSchema) });
export const AcpBotSaveResultSchema = z.strictObject({ bot: AcpBotRecordSchema });
export const AcpBotDeleteResultSchema = z.strictObject({ deleted: z.boolean() });
export const AcpBotTestResultSchema = z.strictObject({
  connected: z.boolean(),
  errorCode: z.string().nullable(),
  info: AcpBotTestInfoSchema.nullable(),
});
export const AcpBotStopResultSchema = z.strictObject({ stopped: z.boolean() });
export const AcpBotApproveResultSchema = z.strictObject({ bot: AcpBotRecordSchema });
export const AcpBotRejectResultSchema = z.strictObject({ bot: AcpBotRecordSchema });

/** Error codes of the registry (repository and IPC). */
export const ACP_BOT_REGISTRY_ERROR_CODES = ['NAME_TAKEN', 'NOT_FOUND', 'NOT_PENDING', 'NOT_APPROVED'] as const;
export type AcpBotRegistryErrorCode = (typeof ACP_BOT_REGISTRY_ERROR_CODES)[number];

/** External MCP tools. They exist on the external endpoint only. A bot cannot approve its own registration. */
export const REGISTER_ACP_BOT_TOOL_NAME = 'register_acp_bot' as const;
export const GET_ACP_BOT_REGISTRATION_TOOL_NAME = 'get_acp_bot_registration' as const;
export const ACP_BOT_TOOL_NAMES = [REGISTER_ACP_BOT_TOOL_NAME, GET_ACP_BOT_REGISTRATION_TOOL_NAME] as const;
export type AcpBotToolName = (typeof ACP_BOT_TOOL_NAMES)[number];
export const isAcpBotToolName = (value: unknown): value is AcpBotToolName => (ACP_BOT_TOOL_NAMES as readonly unknown[]).includes(value);

export const GetAcpBotRegistrationInputSchema = z.strictObject({ botId: z.uuid() });
export type GetAcpBotRegistrationInput = z.infer<typeof GetAcpBotRegistrationInputSchema>;
/** `changePending` is true when an approved bot has a change request that waits for approval. */
export const AcpBotRegistrationOutputSchema = z.strictObject({
  botId: z.uuid(),
  approval: AcpBotApprovalSchema,
  changePending: z.boolean(),
});
export type AcpBotRegistrationOutput = z.infer<typeof AcpBotRegistrationOutputSchema>;
