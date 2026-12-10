import {AGENT_MCP_EXTENSION_TOOL_NAMES,AGENT_MEMORY_TOOL_NAMES,AGENT_TASK_TOOL_NAMES,AGENT_WORKER_TOOL_NAMES,REPLY_PLAN_TOOL_NAMES,type AgentMcpLaunch} from '@line-agent/contracts';

/** Child-environment variable that carries the per-run internal MCP capability. */
export const INTERNAL_MCP_TOKEN_ENV='LINEJS_INTERNAL_MCP_TOKEN';
/** Claude's per-tool MCP timeout variable; send_to_target can wait for a paced queue of LINE sends. */
export const CLAUDE_MCP_TOOL_TIMEOUT_ENV='MCP_TOOL_TIMEOUT';
/** Provider-side MCP tool timeout for the linejs server: above the 30 minute limit of codex_assist (the server backstop is 1850 s). */
export const LINEJS_MCP_TOOL_TIMEOUT_SEC=1860;
export const LINEJS_MCP_SERVER='linejs';
export const claudePermissionPromptToolName=`mcp__${LINEJS_MCP_SERVER}__request_permission`;
/**
 * Fixed tool catalog exposed to built-in Agents. The server still hides query_agent_room_history outside the Agent room,
 * and the send and schedule tools from every principal except the Primary Admin and the desktop operator.
 * forward_to_session is offered only to a job of the Primary Admin in the direct chat of the Agent account.
 * get_chat_rules and set_chat_rules are offered only to a LINE job of the Primary Admin in a group or room.
 * get_chat_notes and update_chat_notes are offered to every job except task and schedule jobs.
 * todo_list and todo_update are offered to a job of the Primary Admin and to the desktop operator. todo_add is also offered to a chat job in a
 * group or room and to a schedule job of a forwarding rule.
 * reply_plan, reply_item and reply_item_skip are offered only to a LINE job in a direct chat that is not a free-mode job.
 * start_worker, list_workers and stop_worker are offered only to a Codex main Agent job of the Primary Admin in a LINE direct chat (never to a member or a worker job).
 * save_memory, search_memory, rate_memory, manage_skill, search_skills and set_session_state are offered only to a job
 * that has a principal: a LINE job in a direct chat that is not a free-mode job (the chat partner) and an Agent room job (the Primary Admin).
 * codex_assist is offered to the desktop operator, the Primary Admin and a task job.
 * delete_files and save_message_attachment are offered only to a LINE job that has at least one writable folder (a writable project folder, or its chat folder with chat_folder.write).
 * send_to_target is also offered to a whitelisted member, with the project folder files of its own chat only (list_send_targets is not).
 * task_create, task_answer, task_list, task_get, task_cancel, task_events and task_update are offered to the desktop operator (internal:ui) and to the Primary Admin
 * (internal:primary_admin:*). task_get, task_events, task_stage, task_trigger_set, task_trigger_remove, task_ask, task_close, task_note_set and task_note_remove are offered to a task job
 * (internal:task:<taskId>). list_mcp_servers, save_mcp_server, delete_mcp_server and set_mcp_server_enabled are offered to the desktop operator
 * (internal:ui) and to the Primary Admin (internal:primary_admin:*) only. Claude refuses a tool that is not in this list (--permission-mode dontAsk) and Codex hides it (enabled_tools).
 * list_chat_notes and get_chat_note are not in this list: the internal tools/list never offers them (they are disabled).
 */
export const LINEJS_MCP_TOOLS=['list_targets','query_target_messages','query_target_messages_by_time','list_active_chats','list_chat_albums','get_chat_album','read_message_attachment','query_agent_room_history','list_send_targets','send_to_target','list_schedules','create_schedule','update_schedule','delete_schedule','list_chat_download_folders','add_chat_download_folder','set_chat_download_folder_description','set_chat_default_download_folder','remove_chat_download_folder','forward_to_session','get_summary_guide','set_summary_guide','get_chat_rules','set_chat_rules','get_chat_notes','update_chat_notes','todo_list','todo_add','todo_update','codex_assist','delete_files','save_message_attachment',...REPLY_PLAN_TOOL_NAMES,...AGENT_MEMORY_TOOL_NAMES,...AGENT_TASK_TOOL_NAMES,...AGENT_WORKER_TOOL_NAMES,...AGENT_MCP_EXTENSION_TOOL_NAMES] as const;
/** Claude's qualified MCP tool names. */
export const claudeMcpToolNames=()=>LINEJS_MCP_TOOLS.map(tool=>`mcp__${LINEJS_MCP_SERVER}__${tool}`);

/** Launch-only Claude MCP config. The bearer value is a variable reference resolved from the child environment. */
export function claudeMcpConfig(mcp:Pick<AgentMcpLaunch,'endpoint'>|undefined,extensionServers:Record<string,Record<string,unknown>>={}):string {
  const linejs=mcp?{[LINEJS_MCP_SERVER]:{type:'http',url:mcp.endpoint,headers:{Authorization:`Bearer \${${INTERNAL_MCP_TOKEN_ENV}}`}}}:{};
  // linejs is listed first and an extension of the same name can never replace it.
  return JSON.stringify({mcpServers:{...linejs,...Object.fromEntries(Object.entries(extensionServers).filter(([name])=>name!==LINEJS_MCP_SERVER))}});
}
/** Launch-only Codex `-c` overrides; they reference the token env var by name only. */
export function codexMcpOverrides(mcp:AgentMcpLaunch):string[] {
  const prefix=`mcp_servers.${LINEJS_MCP_SERVER}`;
  return [
    '-c',`${prefix}.url=${JSON.stringify(mcp.endpoint)}`,
    '-c',`${prefix}.bearer_token_env_var=${JSON.stringify(INTERNAL_MCP_TOKEN_ENV)}`,
    '-c',`${prefix}.enabled_tools=${JSON.stringify([...LINEJS_MCP_TOOLS])}`,
    '-c',`${prefix}.tool_timeout_sec=${LINEJS_MCP_TOOL_TIMEOUT_SEC}`,
    // Per-tool approval (McpServerToolConfig.approval_mode); the Primary Admin's own request is the approval for sends.
    ...LINEJS_MCP_TOOLS.flatMap(tool=>['-c',`${prefix}.tools.${tool}.approval_mode="approve"`]),
  ];
}
