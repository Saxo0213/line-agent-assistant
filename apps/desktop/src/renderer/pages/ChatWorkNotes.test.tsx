// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChatNotesView } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { LocaleProvider } from '../locale-context.js';
import { ChatWorkNotes } from './ChatWorkNotes.js';

afterEach(() => cleanup());

const route = { accountId: 'acct-1', chatType: 'group' as const, chatId: 'group-1' };
const view = (text: string, version: number): ChatNotesView => ({
  note: { text, version, updatedAt: '2026-12-01T00:00:00.000Z', author: 'agent' },
  versions: Array.from({ length: version }, (_, index) => ({ version: version - index, createdAt: '2026-12-01T00:00:00.000Z', author: index === 0 ? 'agent' as const : 'admin' as const, bytes: 3 })),
});

function renderNotes(api: Partial<DesktopApi>, locale: 'en' | 'zh-TW' = 'en') {
  return render(<LocaleProvider value={{ status: 'loaded', effectiveLocale: locale, preference: locale, busy: false, error: null, retry() {}, retryRestart() {}, setPreference() {} }}>
    <ChatWorkNotes api={api as DesktopApi} route={route} />
  </LocaleProvider>);
}

describe('ChatWorkNotes', () => {
  it('shows the note, saves an edit with the base version and shows a conflict with the current text', async () => {
    const getChatWorkNotes = vi.fn(async () => ({ type: 'getChatWorkNotes' as const, requestId: 'r', ok: true as const, view: view('fact', 2) }));
    const saveChatWorkNote = vi.fn()
      .mockResolvedValueOnce({ type: 'saveChatWorkNote', requestId: 'r', ok: true, result: { status: 'conflict', view: view('newer', 3) } })
      .mockResolvedValueOnce({ type: 'saveChatWorkNote', requestId: 'r', ok: true, result: { status: 'saved', view: view('mine', 4) } });
    renderNotes({ getChatWorkNotes, saveChatWorkNote } as unknown as Partial<DesktopApi>);
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    const box = await screen.findByRole('textbox');
    expect((box as HTMLTextAreaElement).value).toBe('fact');
    fireEvent.change(box, { target: { value: 'mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveChatWorkNote).toHaveBeenCalledWith({ ...route, text: 'mine', baseVersion: 2 }));
    expect(await screen.findByText(/Another change came first/)).toBeTruthy();
    expect(screen.getByText('newer')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveChatWorkNote).toHaveBeenLastCalledWith({ ...route, text: 'mine', baseVersion: 3 }));
    expect(await screen.findByText('Saved as a new version.')).toBeTruthy();
  });

  it('restores an old version by saving its text as a new version', async () => {
    const getChatWorkNotes = vi.fn(async () => ({ type: 'getChatWorkNotes' as const, requestId: 'r', ok: true as const, view: view('now', 2) }));
    const getChatWorkNoteVersion = vi.fn(async () => ({ type: 'getChatWorkNoteVersion' as const, requestId: 'r', ok: true as const,
      version: { version: 1, text: 'old', createdAt: '2026-12-01T00:00:00.000Z', author: 'admin' as const } }));
    const saveChatWorkNote = vi.fn(async () => ({ type: 'saveChatWorkNote' as const, requestId: 'r', ok: true as const, result: { status: 'saved' as const, view: view('old', 3) } }));
    renderNotes({ getChatWorkNotes, getChatWorkNoteVersion, saveChatWorkNote } as unknown as Partial<DesktopApi>, 'zh-TW');
    fireEvent.click(screen.getByRole('button', { name: '筆記' }));
    await screen.findByRole('textbox');
    fireEvent.click(screen.getByRole('button', { name: '還原' }));
    await waitFor(() => expect(saveChatWorkNote).toHaveBeenCalledWith({ ...route, text: 'old', baseVersion: 2 }));
    expect(await screen.findByText('已還原為新版本。')).toBeTruthy();
  });
});
