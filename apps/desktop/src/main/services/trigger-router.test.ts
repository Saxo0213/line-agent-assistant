import { describe, expect, it } from 'vitest';
import type { InboundEnvelope } from '@line-agent/contracts';
import { modelReply, normalizeModelArgument, normalizeModelForProvider, parseModelCommand } from './model-command.js';
import { composeMentionOnlyPrompt, hasOwnMention, isFolderCommandText, isFreeCommandText, KNOWN_SLASH_COMMANDS, MENTION_ONLY_INSTRUCTION, parseAgentSwitch, parseFolderCommand,
  parseFreeCommand, parsePersonaCommand, parseRulesCommand, PERMISSION_COMMAND_PATTERN, routeTrigger, type TriggerContext } from './trigger-router.js';

const envelope = (overrides: Partial<InboundEnvelope> = {}): InboundEnvelope => ({
  eventId: 'e1', accountId: 'a', chatType: 'group', chatId: 'g', senderId: 'user', messageId: 'm1',
  kind: 'text', text: '@Agent /agent claude fix this', mentionIds: ['agent-mid'],
  mentionRanges: [{ start: 0, end: 6, userId: 'agent-mid' }], replyToMessageId: null,
  ingestion: { source: 'live', cursor: null }, occurredAt: '2026-10-15T00:00:00.000Z', attachments: [], raw: {}, ...overrides,
});
const context = { ownMid: 'agent-mid', agentEnabled: true, senderIsPrimaryAdmin: false,
  workspaceConfigured: true, defaultProvider: 'codex' as const };

describe('routeTrigger', () => {
  it('recognizes only a structured mention of this account MID', () => {
    expect(hasOwnMention(envelope(), 'agent-mid')).toBe(true);
    expect(hasOwnMention(envelope({ text: '@Agent', mentionIds: [], mentionRanges: [] }), 'agent-mid')).toBe(false);
    expect(hasOwnMention(envelope({ mentionRanges: [{ start: 0, end: 6, userId: 'other-mid' }] }), 'agent-mid')).toBe(false);
    expect(hasOwnMention(envelope({ mentionIds: ['agent-mid'], mentionRanges: [] }), 'agent-mid')).toBe(false);
  });
  it('uses an actual UTF-16 Agent mention and command provider while preserving prompt text', () => {
    expect(routeTrigger(envelope(), context)).toEqual({ type: 'prompt', provider: 'claude', prompt: 'fix this', providerPinned: true });
  });
  it('rejects forged mention ID without a valid span', () => {
    expect(routeTrigger(envelope({ mentionRanges: [] }), context)).toEqual({ type: 'ignore' });
  });
  it('does not let a reply to an Agent message bypass the verified group mention gate', () => {
    const reply = envelope({ text: 'continue', mentionIds: [], mentionRanges: [], replyToMessageId: 'prior' });
    expect(routeTrigger(reply, context)).toEqual({ type: 'ignore' });
  });
  it('requires group Agent enablement even with a verified own-MID mention', () => {
    expect(routeTrigger(envelope(), { ...context, agentEnabled: false })).toEqual({ type: 'ignore' });
  });
  it('lets a verified primary administrator mention Agent in a group with room activation off', () => {
    expect(routeTrigger(envelope(), { ...context, agentEnabled: false, senderIsPrimaryAdmin: true }))
      .toEqual({ type: 'prompt', provider: 'claude', prompt: 'fix this', providerPinned: true });
    expect(routeTrigger(envelope({ text: '@Agent /status' }),
      { ...context, agentEnabled: false, senderIsPrimaryAdmin: true })).toEqual({ type: 'status' });
  });
  it('routes direct messages from the immutable primary administrator even when the room toggle is off', () => {
    const direct = envelope({ chatType: 'direct', text: 'hello', mentionIds: [], mentionRanges: [] });
    expect(routeTrigger(direct, context)).toEqual({ type: 'ignore' });
    expect(routeTrigger(direct, { ...context, agentEnabled: false, senderIsPrimaryAdmin: true }))
      .toEqual({ type: 'prompt', provider: 'codex', prompt: 'hello' });
    expect(routeTrigger(direct, { ...context, senderIsPrimaryAdmin: true })).toEqual({ type: 'prompt', provider: 'codex', prompt: 'hello' });
    expect(routeTrigger(direct, { ...context, agentEnabled: true, senderIsPrimaryAdmin: false })).toEqual({ type: 'ignore' });
  });
  it('ignores self, history, non-text, decrypt failures and missing workspace', () => {
    const direct = envelope({ chatType: 'direct', text: 'hello', mentionIds: [], mentionRanges: [] });
    const authorized = { ...context, senderIsPrimaryAdmin: true };
    expect(routeTrigger({ ...direct, senderId: 'agent-mid' }, authorized)).toEqual({ type: 'ignore' });
    expect(routeTrigger({ ...direct, ingestion: { source: 'history', cursor: null } }, authorized)).toEqual({ type: 'ignore' });
    expect(routeTrigger({ ...direct, kind: 'event', text: null, raw: { contentState: 'decrypt_failed' } }, authorized)).toEqual({ type: 'ignore' });
    expect(routeTrigger(direct, { ...authorized, workspaceConfigured: false })).toEqual({ type: 'ignore' });
  });
  it('recognizes control commands and never treats ordinary flags as settings', () => {
    const direct = envelope({ chatType: 'direct', mentionIds: [], mentionRanges: [] });
    const authorized = { ...context, senderIsPrimaryAdmin: true };
    expect(routeTrigger({ ...direct, text: '/stop' }, authorized)).toEqual({ type: 'stop' });
    expect(routeTrigger({ ...direct, text: '/new' }, authorized)).toEqual({ type: 'new' });
    expect(routeTrigger({ ...direct, text: '/status' }, authorized)).toEqual({ type: 'status' });
    expect(routeTrigger({ ...direct, text: '/status' }, context)).toEqual({ type: 'ignore' });
    expect(routeTrigger({ ...direct, text: '--workspace C:\\evil --danger' }, authorized)).toEqual({ type: 'prompt', provider: 'codex', prompt: '--workspace C:\\evil --danger' });
    expect(routeTrigger({ ...direct, text: '  ' }, authorized)).toEqual({ type: 'ignore' });
  });
  it('turns a lone group mention into a call, but keeps free mode and direct chats unchanged', () => {
    const lone = envelope({ text: '@Agent', mentionRanges: [{ start: 0, end: 6, userId: 'agent-mid' }] });
    expect(routeTrigger(lone, context)).toEqual({ type: 'prompt', provider: 'codex', prompt: MENTION_ONLY_INSTRUCTION, mentionOnly: true });
    expect(routeTrigger(lone, { ...context, freeModeActive: true })).toEqual({ type: 'free_message' });
    expect(routeTrigger(lone, { ...context, agentEnabled: false })).toEqual({ type: 'ignore' });
  });
  it('adds the newest 8 context messages oldest first, and still calls when the read fails', async () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({ messageId: `c${index}`, senderName: index === 9 ? '' : `U${index}`,
      kind: index === 8 ? 'image' : 'text', text: index === 7 ? 'x'.repeat(600) : `t${index}`,
      occurredAt: `2026-10-15T00:0${index}:00.000Z` }));
    const prompt = await composeMentionOnlyPrompt(async () => [...rows].reverse().concat(rows[0]!));
    const lines = prompt.split('\n').slice(-8);
    expect(prompt.startsWith(MENTION_ONLY_INSTRUCTION)).toBe(true);
    expect(lines[0]).toBe('U2 08:02 t2');
    expect(lines[5]).toBe(`U7 08:07 ${'x'.repeat(500)}…`);
    expect(lines[6]).toBe('U8 08:08 [圖片]');
    expect(lines[7]).toBe('未知發言人 08:09 t9');
    expect(prompt).not.toContain('t1\n');
    await expect(composeMentionOnlyPrompt(async () => { throw new Error('db down'); })).resolves.toBe(MENTION_ONLY_INSTRUCTION);
  });
  it('does not treat @all as the account own MID', () => {
    expect(routeTrigger(envelope({ text: '@all hello', mentionIds: ['@all'],
      mentionRanges: [{ start: 0, end: 4, userId: '@all' }] }), context)).toEqual({ type: 'ignore' });
  });
});

describe('routeTrigger group free mode', () => {
  const admin = { ...context, senderIsPrimaryAdmin: true };
  const plain = (text: string) => envelope({ text, mentionIds: [], mentionRanges: [] });

  it('parses /free, /free N and /free off, with or without an Agent mention', () => {
    expect(routeTrigger(plain('/free'), admin)).toEqual({ type: 'free', action: 'on', minutes: 5, audience: 'whitelist' });
    expect(routeTrigger(plain('/free 30'), admin)).toEqual({ type: 'free', action: 'on', minutes: 30, audience: 'whitelist' });
    expect(routeTrigger(plain('/FREE   120'), admin)).toEqual({ type: 'free', action: 'on', minutes: 120, audience: 'whitelist' });
    expect(routeTrigger(plain('/free off'), admin)).toEqual({ type: 'free', action: 'off' });
    expect(routeTrigger(envelope({ text: '@Agent /free 7' }), admin)).toEqual({ type: 'free', action: 'on', minutes: 7, audience: 'whitelist' });
    expect(routeTrigger(envelope({ text: '@Agent /free off' }), { ...admin, agentEnabled: false })).toEqual({ type: 'free', action: 'off' });
  });
  it('parses /freeAll and /freeAll N with the audience all, with or without an Agent mention', () => {
    expect(routeTrigger(plain('/freeAll'), admin)).toEqual({ type: 'free', action: 'on', minutes: 5, audience: 'all' });
    expect(routeTrigger(plain('/freeall 10'), admin)).toEqual({ type: 'free', action: 'on', minutes: 10, audience: 'all' });
    expect(routeTrigger(plain('/freeAll 10'), admin)).toEqual({ type: 'free', action: 'on', minutes: 10, audience: 'all' });
    expect(routeTrigger(plain('/freeAll off'), admin)).toEqual({ type: 'free', action: 'off' });
    expect(routeTrigger(envelope({ text: '@Agent /freeAll 7' }), admin)).toEqual({ type: 'free', action: 'on', minutes: 7, audience: 'all' });
    expect(routeTrigger(plain('/freeAll 0'), admin)).toEqual({ type: 'free_range' });
    expect(routeTrigger(plain('/freeAll 121'), admin)).toEqual({ type: 'free_range' });
    expect(isFreeCommandText(plain('/freeAll'), 'U-agent')).toBe(true);
  });
  it('a bare /free never turns free mode off, even while it is on', () => {
    expect(routeTrigger(plain('/free'), { ...admin, freeModeActive: true })).toEqual({ type: 'free', action: 'on', minutes: 5, audience: 'whitelist' });
    expect(routeTrigger(plain('/free 9'), { ...admin, freeModeActive: true })).toEqual({ type: 'free', action: 'on', minutes: 9, audience: 'whitelist' });
  });
  it('rejects out-of-range and malformed arguments with the range reply', () => {
    for (const text of ['/free 0', '/free 121', '/free -3', '/free 1.5', '/free abc', '/free 5 6', '/free 99999999']) {
      expect(routeTrigger(plain(text), admin)).toEqual({ type: 'free_range' });
    }
  });
  it('is Primary Administrator only; a member /free is never forwarded to the Agent', () => {
    expect(routeTrigger(plain('/free'), context)).toEqual({ type: 'ignore' });
    expect(routeTrigger(envelope({ text: '@Agent /free' }), context)).toEqual({ type: 'ignore' });
    expect(routeTrigger(plain('/free'), { ...context, freeModeActive: true })).toEqual({ type: 'free_message' });
    expect(routeTrigger({ ...plain('/free'), chatType: 'direct' }, admin)).not.toMatchObject({ type: 'free' });
  });
  it('does not treat /freedom or text after a different word as the command', () => {
    expect(routeTrigger(plain('/freedom'), admin)).toEqual({ type: 'ignore' });
    expect(routeTrigger(plain('please /free'), admin)).toEqual({ type: 'ignore' });
  });
  it('keeps the live/own/decrypt_failed gates for free commands and messages', () => {
    const on = { ...admin, freeModeActive: true };
    expect(routeTrigger({ ...plain('/free'), ingestion: { source: 'history', cursor: null } }, on)).toEqual({ type: 'ignore' });
    expect(routeTrigger({ ...plain('/free'), senderId: 'agent-mid' }, on)).toEqual({ type: 'ignore' });
    expect(routeTrigger({ ...plain('hi'), senderId: 'agent-mid' }, on)).toEqual({ type: 'ignore' });
    expect(routeTrigger({ ...plain('hi'), raw: { contentState: 'decrypt_failed' } }, on)).toEqual({ type: 'ignore' });
    expect(routeTrigger({ ...plain('hi'), kind: 'image', text: null }, on)).toEqual({ type: 'ignore' });
  });
  it('treats any member text as addressed to the Agent only while free mode is on', () => {
    expect(routeTrigger(plain('hello everyone'), context)).toEqual({ type: 'ignore' });
    expect(routeTrigger(plain('hello everyone'), { ...context, freeModeActive: true })).toEqual({ type: 'free_message' });
    expect(routeTrigger(plain('hello'), { ...context, agentEnabled: false, freeModeActive: true })).toEqual({ type: 'free_message' });
    expect(routeTrigger(plain('hello'), { ...admin, freeModeActive: true })).toEqual({ type: 'free_message' });
  });
  it('keeps an explicit mention on the normal path while on (admin prompt, /stop, /new, /status)', () => {
    const on = { ...admin, freeModeActive: true };
    expect(routeTrigger(envelope({ text: '@Agent fix this' }), on)).toEqual({ type: 'prompt', provider: 'codex', prompt: 'fix this' });
    expect(routeTrigger(envelope({ text: '@Agent /stop' }), on)).toEqual({ type: 'stop' });
    expect(routeTrigger(envelope({ text: '@Agent /status' }), on)).toEqual({ type: 'status' });
    expect(routeTrigger(envelope({ text: '@Agent /new' }), on)).toEqual({ type: 'new' });
  });
});

describe('/folder command parsing', () => {
  it.each([
    ['/folder D:\\Projects\\Alpha', { type: 'folder', action: 'bind', path: 'D:\\Projects\\Alpha', mode: 'READ' }],
    ['/folder rw D:\\Projects\\Alpha', { type: 'folder', action: 'bind', path: 'D:\\Projects\\Alpha', mode: 'READ_WRITE' }],
    ['/FOLDER RW D:\\Projects\\Alpha', { type: 'folder', action: 'bind', path: 'D:\\Projects\\Alpha', mode: 'READ_WRITE' }],
    ['/folder D:\\公司 專案\\第一季 報告', { type: 'folder', action: 'bind', path: 'D:\\公司 專案\\第一季 報告', mode: 'READ' }],
    ['/folder "D:\\My Projects\\Alpha"', { type: 'folder', action: 'bind', path: 'D:\\My Projects\\Alpha', mode: 'READ' }],
    ['/folder rw \'D:\\My Projects\\Alpha\'', { type: 'folder', action: 'bind', path: 'D:\\My Projects\\Alpha', mode: 'READ_WRITE' }],
    ['/folder rw \u201CD:\\My Projects\\Alpha\u201D', { type: 'folder', action: 'bind', path: 'D:\\My Projects\\Alpha', mode: 'READ_WRITE' }],
    ['/folder \\\\server\\share\\Alpha', { type: 'folder', action: 'bind', path: '\\\\server\\share\\Alpha', mode: 'READ' }],
    ['/folder', { type: 'folder', action: 'list' }],
    ['/folder temp', { type: 'folder', action: 'temp_show' }],
    ['/folder temp off', { type: 'folder', action: 'temp_off' }],
    ['/folder temp retry', { type: 'folder', action: 'temp_retry' }],
    ['/folder temp "D:\\Extra Storage\\Chat"', { type: 'folder', action: 'temp_set', path: 'D:\\Extra Storage\\Chat' }],
    ['/folder   ', { type: 'folder', action: 'list' }],
    ['/folder off', { type: 'folder', action: 'off', path: null }],
    ['/folder OFF', { type: 'folder', action: 'off', path: null }],
    ['/folder off D:\\Projects\\Alpha', { type: 'folder', action: 'off', path: 'D:\\Projects\\Alpha' }],
    ['/folder off "D:\\My Projects\\Alpha"', { type: 'folder', action: 'off', path: 'D:\\My Projects\\Alpha' }],
    ['/folder rw', { type: 'folder', action: 'usage' }],
    ['/folder ""', { type: 'folder', action: 'usage' }],
  ])('parses %s', (text, expected) => {
    expect(parseFolderCommand(text)).toEqual(expected);
  });

  it('does not treat other words or sentences as the command', () => {
    for (const text of ['/folders D:\\x', '/folderD:\\x', 'please /folder D:\\x', 'folder D:\\x', '/free', '']) expect(parseFolderCommand(text)).toBeNull();
  });

  it('sees the command with or without an Agent mention, in every chat type', () => {
    expect(isFolderCommandText(envelope({ text: '@Agent /folder rw D:\\x' }), 'agent-mid')).toBe(true);
    expect(isFolderCommandText(envelope({ text: '/folder D:\\x', mentionIds: [], mentionRanges: [] }), 'agent-mid')).toBe(true);
    expect(isFolderCommandText(envelope({ chatType: 'direct', text: '/folder', mentionIds: [], mentionRanges: [] }), 'agent-mid')).toBe(true);
    expect(isFolderCommandText(envelope({ text: '@Agent hello' }), 'agent-mid')).toBe(false);
  });

  it('executes the command only for the Primary Admin; anyone else is an ordinary message', () => {
    const admin = { ...context, senderIsFolderAdmin: true, senderIsPrimaryAdmin: true };
    const bind = { type: 'folder', action: 'bind', path: 'D:\\x', mode: 'READ_WRITE' };
    expect(routeTrigger(envelope({ text: '@Agent /folder rw D:\\x' }), admin)).toEqual(bind);
    expect(routeTrigger(envelope({ text: '/folder rw D:\\x', mentionIds: [], mentionRanges: [] }), admin)).toEqual(bind);
    expect(routeTrigger(envelope({ chatType: 'direct', text: '/folder rw D:\\x', mentionIds: [], mentionRanges: [] }), admin)).toEqual(bind);
    const ordinary = { type: 'prompt', provider: 'codex', prompt: '/folder rw D:\\x' };
    expect(routeTrigger(envelope({ text: '@Agent /folder rw D:\\x' }), context)).toEqual(ordinary);
    expect(routeTrigger(envelope({ text: '@Agent /folder rw D:\\x' }), { ...context, senderIsPrimaryAdmin: true })).toEqual(ordinary);
    expect(routeTrigger(envelope({ text: '@Agent /folder rw D:\\x' }), { ...context, agentEnabled: false })).toEqual({ type: 'ignore' });
    expect(routeTrigger(envelope({ text: '/folder rw D:\\x', mentionIds: [], mentionRanges: [] }), context)).toEqual({ type: 'ignore' });
    expect(routeTrigger(envelope({ chatType: 'direct', text: '/folder', mentionIds: [], mentionRanges: [] }), context)).toEqual({ type: 'ignore' });
    expect(routeTrigger(envelope({ text: '/folder D:\\x', mentionIds: [], mentionRanges: [] }), { ...admin, freeModeActive: true })).toEqual({ type: 'folder', action: 'bind', path: 'D:\\x', mode: 'READ' });
    expect(routeTrigger(envelope({ text: '/folder D:\\x', mentionIds: [], mentionRanges: [] }), { ...context, freeModeActive: true })).toEqual({ type: 'free_message' });
  });
});

describe('bare /agent switch commands', () => {
  const mention = { mentionIds: ['agent-mid'], mentionRanges: [{ start: 0, end: 6, userId: 'agent-mid' }] };
  const admin = { ...context, senderIsPrimaryAdmin: true, primaryAdmin: true };
  it('parses claude, codex and default case-insensitively, and nothing with content', () => {
    expect(parseAgentSwitch('/agent claude')).toEqual({ provider: 'claude' });
    expect(parseAgentSwitch(' /AGENT Codex ')).toEqual({ provider: 'codex' });
    expect(parseAgentSwitch('/agent default')).toEqual({ provider: 'default' });
    expect(parseAgentSwitch('/agent claude fix this')).toBeNull();
    expect(parseAgentSwitch('/agent')).toBeNull();
  });
  it('lets only the Primary Administrator switch; a served member gets the usage hint; default from others is ordinary text', () => {
    expect(routeTrigger(envelope({ text: '@Agent /agent codex', ...mention }), admin)).toEqual({ type: 'agent_provider', provider: 'codex' });
    expect(routeTrigger(envelope({ text: '@Agent /agent default', ...mention }), admin)).toEqual({ type: 'agent_provider', provider: 'default' });
    expect(routeTrigger(envelope({ text: '@Agent /agent claude', ...mention }), context)).toEqual({ type: 'agent_usage', provider: 'claude' });
    expect(routeTrigger(envelope({ text: '@Agent /agent default', ...mention }), context))
      .toEqual({ type: 'prompt', provider: 'codex', prompt: '/agent default' });
    expect(routeTrigger(envelope({ text: '@Agent /agent claude fix this', ...mention }), context)).toEqual({ type: 'prompt', provider: 'claude', prompt: 'fix this', providerPinned: true });
  });
  it('direct chats: only a Primary Administrator switches, a whitelisted friend gets the hint', () => {
    const direct = envelope({ chatType: 'direct', text: '/agent claude', mentionIds: [], mentionRanges: [] });
    expect(routeTrigger(direct, { ...context, senderIsPrimaryAdmin: true, primaryAdmin: true })).toEqual({ type: 'agent_provider', provider: 'claude' });
    expect(routeTrigger(direct, { ...context, senderIsPrimaryAdmin: true, primaryAdmin: false })).toEqual({ type: 'agent_usage', provider: 'claude' });
    expect(routeTrigger(direct, { ...context, senderIsPrimaryAdmin: false })).toEqual({ type: 'ignore' });
  });
  it('free mode: the Primary Administrator may omit the mention, a member text stays a free-mode message', () => {
    const bare = envelope({ text: '/agent claude', mentionIds: [], mentionRanges: [] });
    expect(routeTrigger(bare, { ...admin, freeModeActive: true })).toEqual({ type: 'agent_provider', provider: 'claude' });
    expect(routeTrigger(bare, admin)).toEqual({ type: 'ignore' });
    expect(routeTrigger(bare, { ...context, freeModeActive: true })).toEqual({ type: 'free_message' });
  });
});

describe('provider quota system command', () => {
  const mention={mentionIds:['agent-mid'],mentionRanges:[{start:0,end:6,userId:'agent-mid'}]};
  it('routes bare /quota and /額度 without model or workspace admission',()=>{
    const direct=envelope({chatType:'direct',text:'/QuOtA',mentionIds:[],mentionRanges:[]});
    expect(routeTrigger(direct,{...context,senderIsPrimaryAdmin:true,primaryAdmin:true,workspaceConfigured:false})).toEqual({type:'agent_quota'});
    expect(routeTrigger(envelope({text:'@Agent /額度',...mention}),{...context,workspaceConfigured:false})).toEqual({type:'agent_quota'});
  });
  it('keeps direct and group sender/room gates',()=>{
    const direct=envelope({chatType:'direct',text:'/quota',mentionIds:[],mentionRanges:[]});
    expect(routeTrigger(direct,{...context,primaryAdmin:false,senderIsPrimaryAdmin:false})).toEqual({type:'ignore'});
    expect(routeTrigger(envelope({text:'@Agent /quota',...mention}),{...context,agentEnabled:false})).toEqual({type:'ignore'});
    expect(routeTrigger(envelope({text:'@Agent /quota',...mention}),{...context,agentEnabled:true})).toEqual({type:'agent_quota'});
    expect(routeTrigger(envelope({text:'@Agent /quota now',...mention}),context).type).not.toBe('agent_quota');
  });
  it('routes /ver and /版本 to app_version with the /quota gates',()=>{
    const direct=(text:string)=>envelope({chatType:'direct',text,mentionIds:[],mentionRanges:[]});
    const admin={...context,senderIsPrimaryAdmin:true,primaryAdmin:true};
    expect(routeTrigger(direct('/ver'),admin)).toEqual({type:'app_version'});
    expect(routeTrigger(direct('/版本'),admin)).toEqual({type:'app_version'});
    expect(routeTrigger(direct('/ver'),{...context,primaryAdmin:false,senderIsPrimaryAdmin:false})).toEqual({type:'ignore'});
    expect(routeTrigger(envelope({text:'/ver',mentionIds:[],mentionRanges:[]}),{...context,agentEnabled:true}).type).not.toBe('app_version');
    expect(routeTrigger(envelope({text:'@Agent /ver',...mention}),{...context,agentEnabled:true})).toEqual({type:'app_version'});
  });
  it('routes /待辦 and /todo only for the Primary Admin in the one-to-one chat',()=>{
    const direct=(text:string)=>envelope({chatType:'direct',text,mentionIds:[],mentionRanges:[]});
    const admin={...context,senderIsPrimaryAdmin:true,primaryAdmin:true,senderIsFolderAdmin:true};
    expect(routeTrigger(direct('/待辦'),admin)).toEqual({type:'todo_list'});
    expect(routeTrigger(direct('/todo 完成 1 3'),admin)).toEqual({type:'todo_set',status:'done',numbers:[1,3]});
    expect(routeTrigger(direct('/待辦 忽略 x'),admin)).toEqual({type:'todo_usage'});
    expect(routeTrigger(direct('/待辦'),{...admin,senderIsFolderAdmin:false}).type).not.toBe('todo_list');
    expect(routeTrigger(envelope({text:'@Agent /待辦'}),admin).type).not.toBe('todo_list');
    expect(routeTrigger(envelope({text:'/待辦',mentionIds:[],mentionRanges:[]}),admin).type).not.toBe('todo_list');
  });
  it('routes /記憶 to a local command for every served sender of the one-to-one chat, and /learn to the Agent as a prompt',()=>{
    const direct=(text:string)=>envelope({chatType:'direct',text,mentionIds:[],mentionRanges:[]});
    const admin={...context,senderIsPrimaryAdmin:true,primaryAdmin:true};
    const friend={...context,senderIsPrimaryAdmin:true,primaryAdmin:false};
    const id='3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b';
    for (const served of [admin,friend]) {
      expect(routeTrigger(direct('/記憶'),served)).toEqual({type:'memory_list'});
      expect(routeTrigger(direct(`/記憶 封存 ${id}`),served)).toEqual({type:'memory_archive',id});
      expect(routeTrigger(direct('/記憶 封存 not-an-id'),served)).toEqual({type:'memory_usage'});
      expect(routeTrigger(direct('/記憶 刪除 1'),served)).toEqual({type:'memory_usage'});
      expect(routeTrigger(direct('/記憶 2'),served)).toEqual({type:'memory_list',page:2});
      expect(routeTrigger(direct('/記憶 0'),served)).toEqual({type:'memory_usage'});
    }
    // Not served, or not the one-to-one chat: no local command.
    expect(routeTrigger(direct('/記憶'),{...context,senderIsPrimaryAdmin:false})).toEqual({type:'ignore'});
    expect(routeTrigger(envelope({text:'@Agent /記憶'}),admin).type).not.toBe('memory_list');
    // /learn is no unknown command: it is a normal prompt, text unchanged.
    expect(KNOWN_SLASH_COMMANDS.has('/learn')).toBe(true);
    expect(routeTrigger(direct('/learn 報價流程'),admin)).toEqual({type:'prompt',provider:'codex',prompt:'/learn 報價流程'});
    expect(routeTrigger(direct('/learn'),friend)).toEqual({type:'prompt',provider:'codex',prompt:'/learn'});
  });
  it('answers an unknown slash command from the senders of /help, with no Agent job',()=>{
    const direct=(text:string)=>envelope({chatType:'direct',text,mentionIds:[],mentionRanges:[]});
    const admin={...context,senderIsPrimaryAdmin:true,primaryAdmin:true};
    expect(routeTrigger(direct('/xyz'),admin)).toEqual({type:'unknown_command',command:'/xyz'});
    expect(routeTrigger(direct('/updata'),admin)).toEqual({type:'unknown_command',command:'/updata'});
    expect(routeTrigger(direct('/xyz a b'),admin)).toEqual({type:'unknown_command',command:'/xyz'});
    expect(routeTrigger(direct(`/${'a'.repeat(40)}`),admin)).toEqual({type:'unknown_command',command:`/${'a'.repeat(31)}`});
    // A member (not the Primary Admin) keeps the current route.
    expect(routeTrigger(direct('/xyz'),{...context,primaryAdmin:false,senderIsPrimaryAdmin:false})).toEqual({type:'ignore'});
    // Group: a group admin with the mention only.
    const groupAdmin={...context,groupAdmin:true};
    expect(routeTrigger(envelope({text:'@Agent /xyz',...mention}),groupAdmin)).toEqual({type:'unknown_command',command:'/xyz'});
    expect(routeTrigger(envelope({text:'/xyz',mentionIds:[],mentionRanges:[]}),groupAdmin).type).not.toBe('unknown_command');
    expect(routeTrigger(envelope({text:'@Agent /xyz',...mention}),context).type).toBe('prompt');
  });
  it('does not catch known commands, paths or bare slashes',()=>{
    const direct=(text:string)=>envelope({chatType:'direct',text,mentionIds:[],mentionRanges:[]});
    const admin={...context,senderIsPrimaryAdmin:true,primaryAdmin:true};
    for(const text of ['/a/b','/c/Users/x','/','//x','/ x','/new','/stop','/status','/agent claude hi','/model','/folder x','/help','/update']) {
      expect(routeTrigger(direct(text),admin).type).not.toBe('unknown_command');
    }
    expect(routeTrigger(direct('/quota extra'),admin).type).toBe('prompt');
  });
  it('lists a sample of every command parser in KNOWN_SLASH_COMMANDS',()=>{
    const first=(text:string)=>text.split(/\s/,1)[0]!.toLowerCase();
    const samples=['/stop','/new','/status','/help','/說明','/指令','/quota','/額度','/ver','/版本','/agent claude x','/model x','/free 5','/folder rw x',
      '/persona x','/rules x','/權限','/permissions','/update','/更新','/qr 更新','/adduser','/新增使用者'];
    for(const sample of samples) expect(KNOWN_SLASH_COMMANDS.has(first(sample)),sample).toBe(true);
    for(const sample of ['/permissions','/權限']) expect(PERMISSION_COMMAND_PATTERN.test(sample)).toBe(true);
    expect(parseFreeCommand('/free 5')).not.toBeNull();
    expect(parseRulesCommand('/rules x')).not.toBeNull();
    expect(parsePersonaCommand('/persona x')).not.toBeNull();
    expect(parseFolderCommand('/folder x')).not.toBeNull();
    expect(parseModelCommand('/model x')).not.toBeNull();
  });
});

describe('/model command', () => {
  const mention = { mentionIds: ['agent-mid'], mentionRanges: [{ start: 0, end: 6, userId: 'agent-mid' }] };
  const admin = { ...context, senderIsPrimaryAdmin: true, primaryAdmin: true };
  it('normalizes like CliTalkAgent: empty shows, default/reset/預設 clear, anything else is the trimmed argument', () => {
    expect(normalizeModelArgument('')).toEqual({ action: 'show' });
    for (const word of ['default', 'RESET', ' 預設 ']) expect(normalizeModelArgument(word)).toEqual({ action: 'clear' });
    expect(normalizeModelArgument(' OPUS ')).toEqual({ action: 'argument', value: 'OPUS' });
    expect(normalizeModelArgument('gpt-5.2-codex')).toEqual({ action: 'argument', value: 'gpt-5.2-codex' });
  });
  it('validates the argument per provider', () => {
    for (const model of ['haiku', 'sonnet', 'opus']) expect(normalizeModelForProvider('claude', model.toUpperCase())).toEqual({ ok: true, model });
    expect(normalizeModelForProvider('claude', 'gpt-5')).toEqual({ ok: false, error: 'unknown Claude model (use haiku / sonnet / opus / default)' });
    expect(normalizeModelForProvider('codex', ' gpt-5.2-codex ')).toEqual({ ok: true, model: 'gpt-5.2-codex' });
    for (const bad of ['opus', 'Sonnet', 'a b', 'x'.repeat(129)]) expect(normalizeModelForProvider('codex', bad)).toEqual({ ok: false, error: 'invalid Codex model ID (use letters, numbers, . _ : / -; max 128 characters)' });
  });
  it('parses only /model and /model <argument>', () => {
    expect(parseModelCommand('/model')).toEqual({ action: 'show' });
    expect(parseModelCommand(' /MODEL opus ')).toEqual({ action: 'argument', value: 'opus' });
    expect(parseModelCommand('/models')).toBeNull();
    expect(parseModelCommand('please /model')).toBeNull();
  });
  it('replies with the fixed texts', () => {
    expect(modelReply('claude', { action: 'show' }, null)).toBe('🧠 你目前的 Claude 模型：預設\n切換：/model <haiku / sonnet / opus>；回預設：/model default');
    expect(modelReply('codex', { action: 'show' }, 'gpt-5')).toBe('🧠 你目前的 Codex 模型：gpt-5\n切換：/model <Codex model ID（例如 gpt-5.2-codex）>；回預設：/model default');
    expect(modelReply('claude', { action: 'clear' }, 'opus')).toBe('🧠 已回到 Claude 預設模型。下一則訊息起生效。');
    expect(modelReply('codex', { action: 'argument', value: 'gpt-5' }, null)).toBe('🧠 已切換到 gpt-5。下一則訊息起生效。');
    expect(modelReply('claude', { action: 'argument', value: 'HAIKU' }, null)).toBe('🧠 已切換到 haiku。下一則訊息起生效。');
    expect(modelReply('claude', { action: 'argument', value: 'x' }, null)).toBe('⚠️ Claude 模型無效：unknown Claude model (use haiku / sonnet / opus / default)');
  });
  it('routes the Primary Administrator to agent_model in a group and a direct chat, with no Agent job', () => {
    expect(routeTrigger(envelope({ text: '@Agent /model', ...mention }), admin)).toEqual({ type: 'agent_model', command: { action: 'show' } });
    expect(routeTrigger(envelope({ text: '@Agent /model sonnet', ...mention }), admin)).toEqual({ type: 'agent_model', command: { action: 'argument', value: 'sonnet' } });
    expect(routeTrigger(envelope({ text: '@Agent /model default', ...mention }), admin)).toEqual({ type: 'agent_model', command: { action: 'clear' } });
    expect(routeTrigger(envelope({ text: '@Agent /model xyz', ...mention }), admin)).toEqual({ type: 'agent_model', command: { action: 'argument', value: 'xyz' } });
    const direct = envelope({ chatType: 'direct', text: '/model opus', mentionIds: [], mentionRanges: [] });
    expect(routeTrigger(direct, admin)).toEqual({ type: 'agent_model', command: { action: 'argument', value: 'opus' } });
  });
  it('answers /權限 and /permissions in a group with the hint for a served sender only, never as an Agent prompt', () => {
    const served = { ...context, agentEnabled: true };
    const unserved = { ...context, agentEnabled: false };
    for (const text of ['/權限', '/permissions', '@Agent /權限', '@Agent /Permissions']) {
      const source = envelope({ text, ...(text.startsWith('@') ? {} : { mentionIds: [], mentionRanges: [] }) });
      expect(routeTrigger(source, served)).toEqual({ type: 'permission_hint' });
      expect(routeTrigger(source, { ...unserved, senderIsPrimaryAdmin: true })).toEqual({ type: 'permission_hint' });
      expect(routeTrigger(source, unserved)).toEqual({ type: 'ignore' });
    }
    const direct = envelope({ chatType: 'direct', text: '/權限', mentionIds: [], mentionRanges: [] });
    expect(routeTrigger(direct, { ...context, senderIsPrimaryAdmin: true }).type).not.toBe('permission_hint');
  });
  it('a served non-administrator never changes the model: the text is ordinary, like /agent default', () => {
    expect(routeTrigger(envelope({ text: '@Agent /model opus', ...mention }), context)).toEqual({ type: 'prompt', provider: 'codex', prompt: '/model opus' });
    const direct = envelope({ chatType: 'direct', text: '/model opus', mentionIds: [], mentionRanges: [] });
    expect(routeTrigger(direct, { ...context, senderIsPrimaryAdmin: true, primaryAdmin: false })).toEqual({ type: 'prompt', provider: 'codex', prompt: '/model opus' });
    expect(routeTrigger(direct, { ...context, senderIsPrimaryAdmin: false })).toEqual({ type: 'ignore' });
  });
  it('routes /help, /說明 and /指令 to help only for the Primary Administrator in the one-to-one chat', () => {
    const adminContext = { ...context, senderIsPrimaryAdmin: true, primaryAdmin: true };
    for (const word of ['/help', '/HELP', '/說明', '/指令']) {
      const direct = envelope({ chatType: 'direct', text: word, mentionIds: [], mentionRanges: [] });
      expect(routeTrigger(direct, adminContext)).toEqual({ type: 'help' });
      // A whitelisted friend in a 1:1 chat is served but is not the Primary Administrator: ordinary text.
      expect(routeTrigger(direct, { ...context, senderIsPrimaryAdmin: true, primaryAdmin: false }).type).toBe('prompt');
      expect(routeTrigger(direct, context)).toEqual({ type: 'ignore' });
      // A group or room, even for the Primary Administrator with the mention, is not a help command.
      expect(routeTrigger(envelope({ text: `@Agent ${word}`, ...mention }), adminContext).type).not.toBe('help');
      expect(routeTrigger(envelope({ text: `@Agent ${word}`, ...mention }), context).type).not.toBe('help');
    }
  });
});

describe('group admin routing', () => {
  const mention = { mentionIds: ['agent-mid'], mentionRanges: [{ start: 0, end: 6, userId: 'agent-mid' }] };
  const groupAdmin: TriggerContext = { ...context, senderIsPrimaryAdmin: true, primaryAdmin: true, senderIsFolderAdmin: false, groupAdmin: true };
  const route = (text: string, ctx: TriggerContext = groupAdmin, chatType: 'group' | 'room' = 'group') =>
    routeTrigger(envelope({ text, chatType, ...(text.startsWith('@Agent') ? mention : { mentionIds: [], mentionRanges: [] }) }), ctx);
  it('gets the commands of its own group', () => {
    expect(route('@Agent /quota').type).toBe('agent_quota');
    expect(route('/persona quiet').type).toBe('persona');
    expect(route('/rules clear').type).toBe('rules');
    expect(route('/free 10').type).toBe('free');
    expect(route('@Agent /agent claude').type).toBe('agent_provider');
    expect(route('@Agent /model opus').type).toBe('agent_model');
    expect(route('@Agent /stop').type).toBe('stop');
    expect(route('@Agent /new').type).toBe('new');
    expect(route('@Agent /status').type).toBe('status');
    expect(route('@Agent /help').type).toBe('help');
    expect(route('@Agent /指令', groupAdmin, 'room').type).toBe('help');
    expect(route('/agent default', { ...groupAdmin, freeModeActive: true }).type).toBe('agent_provider');
  });
  it('does not get /folder or /權限; a member without the role does not get /help', () => {
    expect(route('/folder').type).not.toBe('folder');
    expect(route('@Agent /權限').type).toBe('permission_hint');
    expect(route('@Agent /help', { ...context, senderIsPrimaryAdmin: false }).type).not.toBe('help');
    expect(route('/help').type).not.toBe('help');
  });
});

describe('/agent agy', () => {
  it('parses agy', () => {
    expect(parseAgentSwitch('/agent agy')).toEqual({ provider: 'agy' });
  });
});
