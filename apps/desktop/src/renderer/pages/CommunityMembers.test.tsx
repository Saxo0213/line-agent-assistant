// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { CommunityMemberDto } from '@line-agent/contracts';
import { CommunityMembers } from './CommunityMembers.js';
import type { DesktopApi } from '../../preload/api.js';
import { renderWithAgentLocale } from './agentTestLocale.js';

afterEach(() => cleanup());

const CHAT = `m${'1'.repeat(32)}`;
const ALICE = `p${'a'.repeat(32)}`;
const BOB = `p${'b'.repeat(32)}`;
const grant = (role: 'MEMBER' | 'PRIMARY_ADMIN', status: 'ACTIVE' | 'REVOKED') => ({ role, level: 'AGENT_USE' as const, status, version: 1, updatedAt: '2026-12-09T00:00:00.000Z' });

function makeApi(members: () => CommunityMemberDto[]) {
  const setCommunityMemberGrant = vi.fn(async () => ({ type: 'setCommunityMemberGrant', requestId: 'r', ok: true, grant: grant('MEMBER', 'ACTIVE') }));
  const listCommunityMembers = vi.fn(async () => ({ type: 'listCommunityMembers', requestId: 'r', ok: true, squareMid: `s${'2'.repeat(32)}`, members: members() }));
  return { api: { listCommunityMembers, setCommunityMemberGrant } as unknown as DesktopApi, setCommunityMemberGrant, listCommunityMembers };
}

describe('CommunityMembers', () => {
  it('lists members by nickname with the grant state', async () => {
    const { api } = makeApi(() => [
      { memberMid: ALICE, nickname: '小明', grant: grant('MEMBER', 'ACTIVE') },
      { memberMid: BOB, nickname: null, grant: null },
    ]);
    renderWithAgentLocale(<CommunityMembers api={api} accountId="acc" chatId={CHAT} />);
    expect(await screen.findByText('小明')).toBeTruthy();
    expect(screen.getByText('（沒有暱稱）')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: '小明 可使用 Agent' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: '（沒有暱稱） 可使用 Agent' }) as HTMLInputElement).checked).toBe(false);
  });

  it('grants AGENT_USE as a MEMBER grant', async () => {
    const { api, setCommunityMemberGrant, listCommunityMembers } = makeApi(() => [{ memberMid: ALICE, nickname: '小明', grant: null }]);
    renderWithAgentLocale(<CommunityMembers api={api} accountId="acc" chatId={CHAT} />);
    const box = await screen.findByRole('checkbox', { name: '小明 可使用 Agent' });
    await act(async () => { fireEvent.click(box); });
    expect(setCommunityMemberGrant).toHaveBeenCalledWith({ accountId: 'acc', chatId: CHAT, memberMid: ALICE, role: 'MEMBER', level: 'AGENT_USE', status: 'ACTIVE' });
    await waitFor(() => expect(listCommunityMembers).toHaveBeenCalledTimes(2));
  });

  it('marks the primary admin and clears it back to a MEMBER grant', async () => {
    const { api, setCommunityMemberGrant } = makeApi(() => [
      { memberMid: ALICE, nickname: '小明', grant: grant('PRIMARY_ADMIN', 'ACTIVE') },
      { memberMid: BOB, nickname: '小華', grant: null },
    ]);
    renderWithAgentLocale(<CommunityMembers api={api} accountId="acc" chatId={CHAT} />);
    const bob = await screen.findByRole('checkbox', { name: '小華 主要管理者本人' });
    expect((screen.getByRole('checkbox', { name: '小明 主要管理者本人' }) as HTMLInputElement).checked).toBe(true);
    await act(async () => { fireEvent.click(bob); });
    expect(setCommunityMemberGrant).toHaveBeenLastCalledWith({ accountId: 'acc', chatId: CHAT, memberMid: BOB, role: 'PRIMARY_ADMIN', level: 'AGENT_USE', status: 'ACTIVE' });
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: '小明 主要管理者本人' })); });
    expect(setCommunityMemberGrant).toHaveBeenLastCalledWith({ accountId: 'acc', chatId: CHAT, memberMid: ALICE, role: 'MEMBER', level: 'AGENT_USE', status: 'ACTIVE' });
  });

  it('keeps the error of a failed save visible after the list reloads', async () => {
    const { api, setCommunityMemberGrant, listCommunityMembers } = makeApi(() => [{ memberMid: ALICE, nickname: '小明', grant: null }]);
    setCommunityMemberGrant.mockRejectedValueOnce(new Error('boom'));
    renderWithAgentLocale(<CommunityMembers api={api} accountId="acc" chatId={CHAT} />);
    const box = await screen.findByRole('checkbox', { name: '小明 可使用 Agent' });
    await act(async () => { fireEvent.click(box); });
    await waitFor(() => expect(listCommunityMembers).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: '小明 可使用 Agent' }) as HTMLInputElement).checked).toBe(false);
  });

  it('shows an error when the list cannot load', async () => {
    const api = { listCommunityMembers: vi.fn(async () => { throw new Error('boom'); }) } as unknown as DesktopApi;
    renderWithAgentLocale(<CommunityMembers api={api} accountId="acc" chatId={CHAT} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
