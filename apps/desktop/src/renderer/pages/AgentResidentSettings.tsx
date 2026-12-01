import React, { useEffect, useState } from 'react';
import {
  AGENT_RESIDENT_IDLE_MINUTES_MAX, AGENT_RESIDENT_IDLE_MINUTES_MIN, AGENT_RESIDENT_MAX_COUNT_MAX, AGENT_RESIDENT_MAX_COUNT_MIN,
  DEFAULT_AGENT_RESIDENT_LIMITS, type AgentResidentLimits,
} from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopText, useSafeErrorText } from '../desktop-i18n.js';

/** The draft is a string, so an empty or partial entry is not a number. Returns null when the text is not a whole number in range. */
function parseWhole(text: string, min: number, max: number): number | null {
  if (!/^\d{1,3}$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= min && value <= max ? value : null;
}

/** Settings > System: the most resident Claude processes and the idle minutes before one closes. A save applies at once. */
export function AgentResidentSettings({ api }: { api: DesktopApi }) {
  const desktopText = useDesktopText();
  const safeErrorText = useSafeErrorText();
  const [maxText, setMaxText] = useState(String(DEFAULT_AGENT_RESIDENT_LIMITS.maxResidents));
  const [idleText, setIdleText] = useState(String(DEFAULT_AGENT_RESIDENT_LIMITS.idleMinutes));
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (typeof api.getAgentResidentLimits !== 'function') return;
    let live = true;
    void api.getAgentResidentLimits().then((limits) => {
      if (!live) return;
      setMaxText(String(limits.maxResidents)); setIdleText(String(limits.idleMinutes)); setLoaded(true);
    }).catch((error: unknown) => { if (live) setMessage(safeErrorText(error, desktopText('residentLoadFailed'))); });
    return () => { live = false; };
  }, [api, desktopText, safeErrorText]);

  if (typeof api.getAgentResidentLimits !== 'function' || typeof api.setAgentResidentLimits !== 'function') return null;

  const maxResidents = parseWhole(maxText, AGENT_RESIDENT_MAX_COUNT_MIN, AGENT_RESIDENT_MAX_COUNT_MAX);
  const idleMinutes = parseWhole(idleText, AGENT_RESIDENT_IDLE_MINUTES_MIN, AGENT_RESIDENT_IDLE_MINUTES_MAX);

  async function save() {
    if (maxResidents === null || idleMinutes === null || busy) return;
    const limits: AgentResidentLimits = { maxResidents, idleMinutes };
    setBusy(true); setMessage('');
    try {
      const saved = await api.setAgentResidentLimits(limits);
      setMaxText(String(saved.maxResidents)); setIdleText(String(saved.idleMinutes)); setMessage(desktopText('residentSaved'));
    } catch (error) { setMessage(safeErrorText(error, desktopText('residentSaveFailed'))); }
    finally { setBusy(false); }
  }

  return <section className="panel agent-resident-settings" aria-labelledby="agent-resident-title">
    <div className="panel-top"><div><h2 id="agent-resident-title">{desktopText('residentTitle')}</h2><p>{desktopText('residentHint')}</p></div>
      <button className="primary" disabled={busy || !loaded || maxResidents === null || idleMinutes === null} onClick={() => void save()}>{desktopText('residentSave')}</button></div>
    <div className="system-location-rows">
      <div className="system-location-row"><label htmlFor="agent-resident-max">{desktopText('residentMaxLabel')}</label><div className="system-location-field">
        <input id="agent-resident-max" type="number" inputMode="numeric" min={AGENT_RESIDENT_MAX_COUNT_MIN} max={AGENT_RESIDENT_MAX_COUNT_MAX} step={1}
          value={maxText} disabled={!loaded || busy} aria-invalid={maxResidents === null} aria-describedby={maxResidents === null ? 'agent-resident-max-error' : undefined}
          onChange={(event) => setMaxText(event.target.value)} />
        {maxResidents === null && <small id="agent-resident-max-error" role="alert">{desktopText('residentMaxError')}</small>}
      </div></div>
      <div className="system-location-row"><label htmlFor="agent-resident-idle">{desktopText('residentIdleLabel')}</label><div className="system-location-field">
        <input id="agent-resident-idle" type="number" inputMode="numeric" min={AGENT_RESIDENT_IDLE_MINUTES_MIN} max={AGENT_RESIDENT_IDLE_MINUTES_MAX} step={1}
          value={idleText} disabled={!loaded || busy} aria-invalid={idleMinutes === null} aria-describedby={idleMinutes === null ? 'agent-resident-idle-error' : undefined}
          onChange={(event) => setIdleText(event.target.value)} />
        {idleMinutes === null && <small id="agent-resident-idle-error" role="alert">{desktopText('residentIdleError')}</small>}
      </div></div>
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}
