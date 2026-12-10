import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatIdentityBlock, GROUP_MENTION_LINE, loadLinejsMcpSkill, loadLinejsSummarySkill, resetLinejsSummarySkill, saveLinejsSummarySkill, withMcpSkill, withOutputChannel } from './mcp-skill.js';
import { resolveSkillsDirectory } from '../resources.js';
import { CREATE_SCHEDULE_TOOL_DEFINITION, LIST_SCHEDULES_TOOL_DEFINITION, LIST_SEND_TARGETS_TOOL_DEFINITION, MCP_TOOL_DEFINITIONS, READ_MESSAGE_ATTACHMENT_TOOL_DEFINITION, UPDATE_SCHEDULE_TOOL_DEFINITION } from './mcp-service.js';

describe('app-owned LINEJS MCP Skill', () => {
  it('ships a secret-free English Skill naming the read-only tools and the reply language', async () => {
    const text = await loadLinejsMcpSkill(resolveSkillsDirectory(false, path.resolve(import.meta.dirname, '../..'), ''));
    expect(text).toContain('list_targets');
    expect(text).toContain('list_send_targets');
    for (const needle of ['Reply in the language of the user', 'Traditional Chinese (Taiwan usage)', 'call a tool', 'give the user the real `error.code`']) expect(text).toContain(needle);
    expect(text).toMatch(/[\u4e00-\u9fff]/);
    expect(text).not.toMatch(/li_job_|la_mcp_|Bearer|LINEJS_INTERNAL_MCP_TOKEN/);
  });
  it('keeps the field guidance of the moved rules in the tool descriptions', () => {
    const byTime = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === 'query_target_messages_by_time')!.description;
    expect(byTime).toContain('With a time condition, use the smallest time range.');
    for (const needle of ['find the message with a message query to get the `attachmentId`', 'When `available` is false: ask the user to send the file again.']) expect(READ_MESSAGE_ATTACHMENT_TOOL_DEFINITION.description).toContain(needle);
    for (const needle of ['[聯絡人卡片]', '`chatId` equal to that mid', 'When no row matches: tell the user']) expect(LIST_SEND_TARGETS_TOOL_DEFINITION.description).toContain(needle);
    for (const needle of ['`nextFireAtTaipei`', '`deliveryLabel`', '`SCHEDULE_LIMIT`']) expect(CREATE_SCHEDULE_TOOL_DEFINITION.description).toContain(needle);
    expect(LIST_SCHEDULES_TOOL_DEFINITION.description).toContain('The system skips a missed fire time');
  });
  it('ships the Summary rules as their own Skill', async () => {
    const text = await loadLinejsSummarySkill(resolveSkillsDirectory(false, path.resolve(import.meta.dirname, '../..'), ''));
    for (const needle of ['name: linejs-summary', 'notes\\YYYY-MM-DD-<主題>.md', '【範圍】', '【概覽】', '【需要你處理】', '【待解決】', '【檔案與連結】', 'Taiwan time']) expect(text).toContain(needle);
    const main = (await loadLinejsMcpSkill(resolveSkillsDirectory(false, path.resolve(import.meta.dirname, '../..'), '')))!;
    expect(main).not.toContain('## Summary');
  });
  it('keeps one editable copy of the Summary Skill that falls back to the default', async () => {
    const skills = resolveSkillsDirectory(false, path.resolve(import.meta.dirname, '../..'), '');
    const user = await mkdtemp(path.join(tmpdir(), 'summary-skill-'));
    try {
      const first = await loadLinejsSummarySkill(skills, user);
      expect(first).toContain('name: linejs-summary');
      expect(await saveLinejsSummarySkill(user, '# changed')).toBe('saved');
      expect(await loadLinejsSummarySkill(skills, user)).toBe('# changed');
      expect(await saveLinejsSummarySkill(user, '  ')).toBe('invalid');
      expect(await resetLinejsSummarySkill(skills, user)).toBe(true);
      expect(await loadLinejsSummarySkill(skills, user)).toBe(first);
    } finally { await rm(user, { recursive: true, force: true }); }
  });
  it('names chat types with the app words', async () => {
    const text = (await loadLinejsMcpSkill(resolveSkillsDirectory(false, path.resolve(import.meta.dirname, '../..'), '')))!;
    for (const needle of ['個人 (direct)', '群組 (group)', '聊天室 (room)', '社群 (community)', '討論串 (thread)', 'Chat type words:']) expect(text).toContain(needle);
  });
  it('adds one channel line per source type', () => {
    expect(withOutputChannel('p', 'ui')).toBe('輸出位置：Agent 聊天室（可使用 Markdown）\n\np');
    expect(withOutputChannel('p', 'line')).toBe('輸出位置：LINE（只能用純文字，不要使用 Markdown）\n不要對 LINE 使用者顯示 App 或工作資料夾的本機絕對路徑；用資料夾的用途或專案資料夾名稱稱呼。\n\np');
    expect(withOutputChannel('p', 'line').match(/輸出位置/g)).toHaveLength(1);
  });
  it('prepends exactly once and tolerates a missing Skill', async () => {
    expect(withMcpSkill('SKILL', 'prompt')).toBe('SKILL\n\n---\n\nprompt');
    expect(withMcpSkill(null, 'prompt')).toBe('prompt');
    const dir = await mkdtemp(path.join(tmpdir(), 'skill-'));
    try {
      expect(await loadLinejsMcpSkill(dir)).toBeNull();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('resolves packaged and development Skill directories', () => {
    expect(resolveSkillsDirectory(true, 'C:\app\dist', 'C:\res')).toBe(path.join('C:\res', 'skills'));
    expect(resolveSkillsDirectory(false, path.join('C:', 'repo', 'apps', 'desktop', 'dist'), 'C:\res')).toBe(path.join('C:', 'repo', 'skills'));
  });
});

describe('schedule tool guidance', () => {
  it('create and update descriptions limit chats to the current request and send unnamed requests to a custom task', () => {
    const create = CREATE_SCHEDULE_TOOL_DEFINITION.description;
    for (const needle of ['Use `targets` only for chats that the user names in the current request', 'else `custom` with the request as `prompt` and empty `targets`', 'At each run the Agent chooses the chats to read']) expect(create).toContain(needle);
    expect(UPDATE_SCHEDULE_TOOL_DEFINITION.description).toContain('names in the current request');
    expect(UPDATE_SCHEDULE_TOOL_DEFINITION.description).toContain('a `custom` task with the request as `prompt` and empty `targets`');
    expect(CREATE_SCHEDULE_TOOL_DEFINITION.inputSchema.properties.targets.description).toContain('Take chats from the current request only');
  });
});

describe('identity block', () => {
  const agent = { accountId: 'acc-1', name: 'AgentDemo' };
  const admin = { accountId: 'acc-1', chatId: 'uadmin', name: '林曉安' };

  it('LINE job in the administrator direct chat: the speaker is the administrator', () => {
    const block = formatIdentityBlock({ agent, admin, current: { accountId: 'acc-1', chatType: 'direct', chatId: 'uadmin', title: '林曉安', isAdmin: true } });
    expect(block).toMatchInlineSnapshot(`
      "【身分】
      Agent 帳號：AgentDemo（accountId=acc-1）
      管理員（主要管理者）：林曉安；與 Agent 的私訊 accountId=acc-1，chatType=direct，chatId=uadmin
      目前對話：林曉安（accountId=acc-1，chatType=direct，chatId=uadmin）；目前對話者就是管理員
      「我／給我／管理員／主要管理者」都指上述管理員；要傳給他時直接用上述 key。"
    `);
    expect(block.length).toBeLessThanOrEqual(600);
  });

  it('LINE group job: names the group and does not claim the speaker is the administrator', () => {
    const block = formatIdentityBlock({ agent, admin, current: { accountId: 'acc-1', chatType: 'group', chatId: 'g1', title: '專案群', isAdmin: false } });
    expect(block).toMatchInlineSnapshot(`
      "【身分】
      Agent 帳號：AgentDemo（accountId=acc-1）
      管理員（主要管理者）：林曉安；與 Agent 的私訊 accountId=acc-1，chatType=direct，chatId=uadmin
      目前對話：專案群（accountId=acc-1，chatType=group，chatId=g1）
      要指名回覆某位成員時，請寫 @成員名稱（名稱需與聊天紀錄顯示的一致），系統會轉成 LINE 標註；沒有對應成員時維持原文。
      「我／給我／管理員／主要管理者」都指上述管理員；要傳給他時直接用上述 key。"
    `);
    expect(block).not.toContain('目前對話者就是管理員');
  });

  it('group and room jobs name the asker and explain @name mentions; direct chats do not', () => {
    const current = { accountId: 'acc-1', chatType: 'group', chatId: 'g1', title: '專案群', isAdmin: false };
    const group = formatIdentityBlock({ agent, admin, current: { ...current, askerName: '小明' } });
    expect(group).toContain('提問者：小明');
    expect(group).toContain(GROUP_MENTION_LINE);
    expect(formatIdentityBlock({ agent, admin, current: { ...current, chatType: 'room' } })).toContain(GROUP_MENTION_LINE);
    expect(formatIdentityBlock({ agent, admin, current: { ...current, chatType: 'room' } })).not.toContain('提問者');
    const community = formatIdentityBlock({ agent, admin, current: { ...current, chatType: 'community', askerName: '小明' } });
    expect(community).toContain('提問者：小明');
    expect(community).toContain(GROUP_MENTION_LINE);
    const direct = formatIdentityBlock({ agent, admin, current: { ...current, chatType: 'direct', askerName: '小明' } });
    expect(direct).not.toContain('提問者');
    expect(direct).not.toContain(GROUP_MENTION_LINE);
  });

  it('Agent room job has no current-conversation line', () => {
    const block = formatIdentityBlock({ agent, admin, current: null });
    expect(block).toMatchInlineSnapshot(`
      "【身分】
      Agent 帳號：AgentDemo（accountId=acc-1）
      管理員（主要管理者）：林曉安；與 Agent 的私訊 accountId=acc-1，chatType=direct，chatId=uadmin
      「我／給我／管理員／主要管理者」都指上述管理員；要傳給他時直接用上述 key。"
    `);
    expect(block).not.toContain('目前對話');
  });

  it('says so when no Primary Admin is linked, and never exceeds 800 characters', () => {
    expect(formatIdentityBlock({ agent, admin: null, current: null })).toContain('尚未連結主要管理者');
    const long = formatIdentityBlock({ agent: { accountId: 'a'.repeat(200), name: 'n'.repeat(200) }, admin: { accountId: 'b'.repeat(200), chatId: 'c'.repeat(200), name: 'm'.repeat(200) },
      current: { accountId: 'd'.repeat(200), chatType: 'group', chatId: 'e'.repeat(200), title: 't'.repeat(200), isAdmin: false } });
    expect(long.length).toBeLessThanOrEqual(800);
  });
});
