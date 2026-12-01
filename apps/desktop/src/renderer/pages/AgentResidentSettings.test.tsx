// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentResidentLimits } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { LocaleProvider, type LocaleState } from '../locale-context.js';
import { AgentResidentSettings } from './AgentResidentSettings.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const value: LocaleState = { status: 'loaded', effectiveLocale: 'zh-TW', preference: 'zh-TW', busy: false, error: null, retry() {}, retryRestart() {}, setPreference() {} };
const makeApi = (saved: AgentResidentLimits = { maxResidents: 3, idleMinutes: 20 }) => ({
  getAgentResidentLimits: vi.fn(async () => saved),
  setAgentResidentLimits: vi.fn(async (limits: AgentResidentLimits) => limits),
}) as unknown as DesktopApi & { setAgentResidentLimits: ReturnType<typeof vi.fn> };
const renderPanel = (api: DesktopApi) => render(<LocaleProvider value={value}><AgentResidentSettings api={api} /></LocaleProvider>);

describe('AgentResidentSettings', () => {
  it('loads the saved limits and saves the edited values', async () => {
    const api = makeApi();
    renderPanel(api);
    const max = await screen.findByLabelText('同時常駐上限') as HTMLInputElement;
    const idle = screen.getByLabelText('閒置幾分鐘後關閉') as HTMLInputElement;
    await waitFor(() => expect(max.value).toBe('3'));
    expect(idle.value).toBe('20');
    expect(screen.getByText('常駐程序讓 Claude 回覆較快；數量越多、閒置越久越佔記憶體。程序關閉後對話仍會接續。')).toBeTruthy();
    fireEvent.change(max, { target: { value: '2' } });
    fireEvent.change(idle, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: '儲存' }));
    await waitFor(() => expect(api.setAgentResidentLimits).toHaveBeenCalledWith({ maxResidents: 2, idleMinutes: 5 }));
    expect(await screen.findByText('已儲存常駐程序設定。')).toBeTruthy();
  });

  it('shows an error next to an out-of-range field and does not save', async () => {
    const api = makeApi();
    renderPanel(api);
    const max = await screen.findByLabelText('同時常駐上限') as HTMLInputElement;
    await waitFor(() => expect(max.value).toBe('3'));
    fireEvent.change(max, { target: { value: '9' } });
    expect(screen.getByText('請輸入 1 到 5 的整數。')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('閒置幾分鐘後關閉'), { target: { value: '61' } });
    expect(screen.getByText('請輸入 1 到 60 的整數。')).toBeTruthy();
    const save = screen.getByRole('button', { name: '儲存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(api.setAgentResidentLimits).not.toHaveBeenCalled();
  });
});
