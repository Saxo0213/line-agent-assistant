import React, { useEffect, useState } from 'react';
import type { JevSettingsStatus } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopText, useSafeErrorText } from '../desktop-i18n.js';

type JevStatus = JevSettingsStatus;

const CONSOLE_URL = 'https://console.typesafe.ai';
const REFRESH_MS = 30_000;
/** Input tokens cost USD 0.042 per 1,000,000. Output tokens are free. */
const cost = (tokens: number): string => (tokens * 0.042 / 1_000_000).toFixed(4);

/**
 * Settings > 助理: the Jev task-message judge. Main stores the flag and the API key. The key is never sent back to the page.
 * The switch is on only when a key is stored; a switch turned on without a saved key is a draft and is off after a reload.
 */
export function JevSettings({ api }: { api: DesktopApi }) {
  const desktopText = useDesktopText();
  const safeErrorText = useSafeErrorText();
  const [status, setStatus] = useState<JevStatus | null>(null);
  const [draftOn, setDraftOn] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const [limitDraft, setLimitDraft] = useState('');
  const [limitTouched, setLimitTouched] = useState(false);

  // Load when the card mounts, then every 30 seconds while it is shown. The draft of the limit follows the stored value until the user types.
  useEffect(() => {
    if (typeof api.getJevSettings !== 'function') return;
    let live = true;
    const load = (first: boolean) => {
      void api.getJevSettings().then((value) => { if (live) setStatus(value); })
        .catch((error: unknown) => { if (live && first) setMessage(safeErrorText(error, desktopText('jevLoadFailed'))); });
    };
    load(true);
    const timer = setInterval(() => load(false), REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [api, desktopText, safeErrorText]);

  useEffect(() => {
    if (status && !limitTouched) setLimitDraft(status.dailyLimit === null ? '' : String(status.dailyLimit));
  }, [status, limitTouched]);

  if (typeof api.getJevSettings !== 'function' || typeof api.setJevApiKey !== 'function' || typeof api.disableJev !== 'function') return null;

  const hasKey = status?.hasKey === true;
  const checked = hasKey || draftOn;
  const showInput = checked && (!hasKey || replacing);

  function toggle(next: boolean) {
    if (busy || !status) return;
    setMessage('');
    if (next) { setDraftOn(true); return; }
    if (hasKey) { setConfirming(true); return; }
    setDraftOn(false); setToken('');
  }

  async function disable() {
    if (busy) return;
    setBusy(true); setMessage('');
    try {
      setStatus(await api.disableJev());
      setDraftOn(false); setReplacing(false); setConfirming(false); setToken('');
    } catch (error) { setMessage(safeErrorText(error, desktopText('jevDisableFailed'))); setConfirming(false); }
    finally { setBusy(false); }
  }

  async function save() {
    const value = token.trim();
    if (busy || value.length < 1 || value.length > 512) return;
    setBusy(true); setMessage('');
    try {
      setStatus(await api.setJevApiKey(value));
      setToken(''); setDraftOn(false); setReplacing(false);
    } catch (error) { setMessage(safeErrorText(error, desktopText('jevSaveFailed'))); }
    finally { setBusy(false); }
  }

  /** Empty input = no limit (null). Anything else must be a whole number from 1 to 1,000,000. */
  function parseLimit(): { ok: true; value: number | null } | { ok: false } {
    const raw = limitDraft.trim();
    if (raw === '') return { ok: true, value: null };
    if (!/^\d{1,7}$/.test(raw)) return { ok: false };
    const value = Number(raw);
    return value >= 1 && value <= 1_000_000 ? { ok: true, value } : { ok: false };
  }

  async function saveLimit() {
    if (busy || typeof api.setJevDailyLimit !== 'function') return;
    const parsed = parseLimit();
    if (!parsed.ok) { setMessage(desktopText('jevDailyLimitInvalid')); return; }
    setBusy(true); setMessage('');
    try {
      setStatus(await api.setJevDailyLimit(parsed.value));
      setLimitTouched(false);
    } catch (error) { setMessage(safeErrorText(error, desktopText('jevDailyLimitSaveFailed'))); }
    finally { setBusy(false); }
  }

  function openConsole() {
    void api.openExternalUrl(CONSOLE_URL).then((result) => {
      if (result.type !== 'openExternalUrl') setMessage(result.type === 'error' ? safeErrorText(result, desktopText('unableToOpenLink')) : desktopText('unableToOpenLink'));
    }).catch((error: unknown) => setMessage(safeErrorText(error, desktopText('unableToOpenLink'))));
  }

  const usage = status?.usage;
  const lastCode = usage?.lastCode ?? null;

  return <section className="panel agent-jev-settings" aria-labelledby="agent-jev-title">
    <div className="panel-top"><h2 id="agent-jev-title">{desktopText('jevTitle')}</h2>
      <button type="button" onClick={openConsole}>{desktopText('jevConsoleOpen')}</button></div>
    <label className="agent-jev-switch"><input type="checkbox" role="switch" checked={checked} disabled={busy || !status}
      onChange={(event) => toggle(event.target.checked)} /> {desktopText('jevSwitch')}</label>
    {confirming && <div className="agent-jev-row" role="alertdialog" aria-label={desktopText('jevConfirmText')}>
      <span>{desktopText('jevConfirmText')}</span>
      <button className="primary" disabled={busy} onClick={() => void disable()}>{desktopText('jevConfirmOk')}</button>
      <button disabled={busy} onClick={() => setConfirming(false)}>{desktopText('jevCancel')}</button>
    </div>}
    {checked && hasKey && !replacing && <div className="agent-jev-row">
      <span>{desktopText('jevTokenSet')}</span>
      <button disabled={busy} onClick={() => { setReplacing(true); setMessage(''); }}>{desktopText('jevReplace')}</button>
    </div>}
    {showInput && <div className="agent-jev-row">
      <label htmlFor="agent-jev-token">{desktopText('jevTokenLabel')}</label>
      <input id="agent-jev-token" type="password" autoComplete="off" spellCheck={false} maxLength={512} value={token} disabled={busy}
        placeholder={desktopText('jevTokenPlaceholder')} onChange={(event) => setToken(event.target.value)} />
      <button className="primary" disabled={busy || token.trim().length < 1} onClick={() => void save()}>{desktopText('jevSave')}</button>
      {hasKey && <button disabled={busy} onClick={() => { setReplacing(false); setToken(''); }}>{desktopText('jevCancel')}</button>}
    </div>}
    {status && <div className="agent-jev-row">
      <label htmlFor="agent-jev-limit">{desktopText('jevDailyLimitLabel')}</label>
      <input id="agent-jev-limit" type="number" inputMode="numeric" min={1} max={1_000_000} step={1} value={limitDraft} disabled={busy}
        placeholder={desktopText('jevDailyLimitPlaceholder')} onChange={(event) => { setLimitDraft(event.target.value); setLimitTouched(true); }} />
      <button className="primary" disabled={busy || !limitTouched} onClick={() => void saveLimit()}>{desktopText('jevDailyLimitSave')}</button>
    </div>}
    {usage && <p className="muted">{desktopText('jevUsageLine', { arg0: usage.dayCalls, arg1: usage.dayInputTokens, arg2: cost(usage.dayInputTokens), arg3: usage.monthCalls, arg4: cost(usage.monthInputTokens) })}</p>}
    {lastCode && <p className="muted" role="status">
      {lastCode === 'jev_no_credit' ? <>{desktopText('jevStatusNoCredit')} <button type="button" onClick={openConsole}>{desktopText('jevStatusConsoleLink')}</button></>
        : lastCode === 'jev_daily_limit' ? desktopText('jevStatusDailyLimit') : desktopText('jevStatusOther', { arg0: lastCode })}
    </p>}
    <p className="muted">{desktopText('jevHint1')}</p>
    {message && <p role="alert">{message}</p>}
  </section>;
}
