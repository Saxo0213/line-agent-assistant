// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { AGENT_PERMISSIONS, type AgentPermissionsView } from '@line-agent/contracts';
import { AgentWhitelistPermissions } from './AgentWhitelistPermissions.js';
import type { DesktopApi } from '../../preload/api.js';
import { renderWithAgentLocale } from './agentTestLocale.js';

afterEach(() => cleanup());

const view: AgentPermissionsView = {
  catalog: AGENT_PERMISSIONS.map((entry) => ({ ...entry })),
  defaults: [],
  subjects: [
    { kind: 'USER', mid: 'acc-member', displayName: '帳號成員', grantScope: 'ACCOUNT', chatScopes: [] },
    { kind: 'USER', mid: 'acc-outsider', displayName: '帳號外人', grantScope: 'ACCOUNT', chatScopes: [] },
    { kind: 'USER', mid: 'chat-member', displayName: '群組授權成員', grantScope: 'CHAT', chatScopes: [{ chatType: 'group', chatId: 'g1' }] },
    { kind: 'USER', mid: 'chat-outsider', displayName: '群組授權外人', grantScope: 'CHAT', chatScopes: [{ chatType: 'group', chatId: 'g1' }] },
  ],
  rules: [],
  links: [],
  folders: [],
  eligibleChats: [{ chatType: 'group', chatId: 'g1', title: '專案群' }],
  groupAdmins: [],
  workspaceRoot: 'D:\\ws',
};

function makeApi(listConversationMembers: unknown) {
  return {
    getAgentPermissions: vi.fn(async () => view),
    getAgentPermissionDefaults: vi.fn(async () => ({ rules: [] })),
    onEvent: vi.fn(() => () => undefined),
    ...(listConversationMembers ? { listConversationMembers } : {}),
  } as unknown as DesktopApi;
}

const optionNames = () => Array.from((screen.getByRole('combobox', { name: '帳號' }) as HTMLSelectElement).options).filter((option) => option.value).map((option) => option.textContent);

function renderFixedGroup(api: DesktopApi) {
  renderWithAgentLocale(<AgentWhitelistPermissions api={api} accountId="agent-1" fixedChat={{ chatType: 'group', chatId: 'g1' }} />);
}

describe('AgentWhitelistPermissions group scope', () => {
  it('lists only group members that hold a whitelist grant', async () => {
    const members = vi.fn(async () => ({ members: [{ mid: 'acc-member', name: 'a' }, { mid: 'chat-member', name: 'c' }] }));
    renderFixedGroup(makeApi(members));
    await waitFor(() => expect(optionNames()).toEqual(['帳號成員', '群組授權成員']));
    expect(members).toHaveBeenCalledWith({ accountId: 'agent-1', chatType: 'group', chatId: 'g1' });
    expect(optionNames()).not.toContain('帳號外人');
    expect(optionNames()).not.toContain('群組授權外人');
  });

  it('shows an empty list while the member read is pending', async () => {
    let release!: (value: { members: Array<{ mid: string; name: string }> }) => void;
    const pending = new Promise<{ members: Array<{ mid: string; name: string }> }>((resolve) => { release = resolve; });
    const api = makeApi(vi.fn(() => pending));
    renderFixedGroup(api);
    await waitFor(() => expect(api.getAgentPermissions).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(optionNames()).toEqual([]);
    await act(async () => { release({ members: [{ mid: 'acc-member', name: 'a' }] }); await pending; });
    await waitFor(() => expect(optionNames()).toEqual(['帳號成員']));
  });

  it('shows an empty list when the member read fails or is absent', async () => {
    renderFixedGroup(makeApi(vi.fn(async () => { throw new Error('read failed'); })));
    await screen.findByRole('combobox', { name: '帳號' });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(optionNames()).toEqual([]);
    cleanup();
    renderFixedGroup(makeApi(undefined));
    await screen.findByRole('combobox', { name: '帳號' });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(optionNames()).toEqual([]);
  });
});
