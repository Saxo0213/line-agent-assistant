import React, { useEffect, useState } from 'react';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopText } from '../desktop-i18n.js';

/** Start at Windows login. Main owns the value; no saved value means on. Renders nothing when the bridge is missing. */
export function AutoStartSwitch({ api }: { api: DesktopApi }) {
  const desktopText = useDesktopText();
  const [value, setValue] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void api.getAutoStart?.().then((state) => { if (live) setValue(state.enabled); }).catch(() => undefined);
    return () => { live = false; };
  }, [api]);
  if (!api.getAutoStart || !api.setAutoStart || value === null) return null;
  async function change(next: boolean) {
    if (busy) return;
    setBusy(true);
    try { setValue((await api.setAutoStart!(next)).enabled); }
    catch { /* The old value stays. */ }
    finally { setBusy(false); }
  }
  return <div className="system-location-row"><span id="auto-start-label">{desktopText('settingsAutoStart')}</span><div className="system-location-field">
    <input type="checkbox" role="switch" aria-labelledby="auto-start-label" aria-describedby="auto-start-help" checked={value} disabled={busy} onChange={(event) => void change(event.target.checked)} />
    <span id="auto-start-help" className="muted">{desktopText('settingsAutoStartHelp')}</span>
  </div></div>;
}
