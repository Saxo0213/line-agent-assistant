// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AppSnapshot, Todo, TodoPage } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { LocaleProvider } from '../locale-context.js';
import { Todos, todoChatOptions } from './Todos.js';

afterEach(() => cleanup());

const todo = (id: string, status: Todo['status'], text: string): Todo => ({ todoId: `00000000-0000-4000-8000-00000000000${id}`, accountId: 'agent', chatType: 'group', chatId: 'g1',
  chatTitle: 'Project group', sourceMessageId: 'm1', senderId: 'u1', senderName: 'Alice', source: 'mention', scheduleId: null, jobId: null, text, status,
  judgeReason: status === 'skipped' ? 'Banter' : null,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', closedAt: status === 'open' || status === 'skipped' ? null : '2026-12-01T01:00:00.000Z' });
const page = (todos: Todo[]): TodoPage => ({ todos, openCount: todos.filter((item) => item.status === 'open').length, chats: [{ chatType: 'group', chatId: 'g1', chatTitle: 'Project group' }] });

function renderTodos(api: Partial<DesktopApi>, extra: Partial<React.ComponentProps<typeof Todos>> = {}) {
  const onCountChange = vi.fn();
  const onOpenChat = vi.fn();
  render(<LocaleProvider value={{ status: 'loaded', effectiveLocale: 'en', preference: 'en', busy: false, error: null, retry() {}, retryRestart() {}, setPreference() {} }}>
    <Todos api={api as DesktopApi} accounts={[]} conversations={[]} headingRef={React.createRef()} revision={0} onCountChange={onCountChange} onOpenChat={onOpenChat} {...extra} />
  </LocaleProvider>);
  return { onCountChange, onOpenChat };
}

describe('Todos page', () => {
  it('shows the reason of a skipped todo and adds it to the todos', async () => {
    const skipped = todo('2', 'skipped', 'haha ok');
    const listTodos = vi.fn(async () => page([skipped]));
    const updateTodo = vi.fn(async () => ({ ...skipped, status: 'open' as const }));
    renderTodos({ listTodos, updateTodo });
    expect(await screen.findByText('Reason: Banter')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add to todos' }));
    await waitFor(() => expect(updateTodo).toHaveBeenCalledWith(skipped.todoId, 'open'));
  });

  it('loads the open todos, reports the count, closes a todo and opens its chat', async () => {
    const open = todo('1', 'open', 'Please reply');
    const listTodos = vi.fn()
      .mockResolvedValueOnce(page([open]))
      .mockResolvedValue(page([]));
    const updateTodo = vi.fn(async () => ({ ...open, status: 'done' as const }));
    const { onCountChange, onOpenChat } = renderTodos({ listTodos, updateTodo });
    expect(await screen.findByText('Please reply')).toBeTruthy();
    expect(listTodos.mock.calls[0]![0]).toMatchObject({ status: 'open' });
    expect(listTodos.mock.calls[0]![0].since).toEqual(expect.any(String));
    expect(onCountChange).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(onOpenChat).toHaveBeenCalledWith(open);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(updateTodo).toHaveBeenCalledWith(open.todoId, 'done'));
    await waitFor(() => expect(screen.queryByText('Please reply')).toBeNull());
    expect(onCountChange).toHaveBeenLastCalledWith(0);
  });

  it('sends the status filter and a manual todo', async () => {
    const listTodos = vi.fn(async (_filter?: unknown) => page([]));
    const addTodo = vi.fn(async () => ({ created: true, todo: todo('2', 'open', 'Call back') }));
    const accounts = [{ accountId: 'agent', productRole: 'AGENT' }] as unknown as AppSnapshot['accounts'];
    const conversations = [{ accountId: 'agent', chatType: 'group', chatId: 'g1', title: 'Project group' }] as unknown as AppSnapshot['conversations'];
    renderTodos({ listTodos, addTodo }, { accounts, conversations });
    await waitFor(() => expect(listTodos).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'all' } });
    await waitFor(() => expect(listTodos.mock.calls.at(-1)![0]).not.toHaveProperty('status'));
    fireEvent.change(screen.getByLabelText('Group or room'), { target: { value: JSON.stringify(['group', 'g1']) } });
    fireEvent.change(screen.getByLabelText('What needs to be done'), { target: { value: 'Call back' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(addTodo).toHaveBeenCalledWith({ chat: { accountId: 'agent', chatType: 'group', chatId: 'g1' }, text: 'Call back' }));
  });

  it('offers each group once, with the Agent account first, and no direct chat', () => {
    const accounts = [{ accountId: 'admin', productRole: 'PRIMARY_ADMIN' }, { accountId: 'agent', productRole: 'AGENT' }] as unknown as AppSnapshot['accounts'];
    const conversations = [
      { accountId: 'admin', chatType: 'group', chatId: 'g1', title: 'Project group' },
      { accountId: 'agent', chatType: 'group', chatId: 'g1', title: 'Project group' },
      { accountId: 'agent', chatType: 'direct', chatId: 'd1', title: 'Friend' },
    ] as unknown as AppSnapshot['conversations'];
    expect(todoChatOptions(accounts, conversations)).toEqual([expect.objectContaining({ accountId: 'agent', chatType: 'group', chatId: 'g1' })]);
  });
});
