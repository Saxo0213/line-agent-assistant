import React, { useEffect, useState } from 'react';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopText } from '../desktop-i18n.js';

/** Automatic capture of the group todos (default on). Main owns the value in the database. Renders nothing while the value loads or when the bridge is missing. */
export function TodoAutoCaptureSwitch({ api, variant = 'row' }: { api: DesktopApi; variant?: 'row' | 'inline' }) {
  const desktopText = useDesktopText();
  const [value, setValue] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void api.getTodoAutoCapture?.().then((enabled) => { if (live) setValue(enabled); }).catch(() => undefined);
    return () => { live = false; };
  }, [api]);
  if (!api.getTodoAutoCapture || !api.setTodoAutoCapture || value === null) return null;
  async function change(next: boolean) {
    if (busy) return;
    setBusy(true);
    try { setValue(await api.setTodoAutoCapture(next)); }
    catch { /* The old value stays. */ }
    finally { setBusy(false); }
  }
  if (variant === 'inline') return <div className="todo-auto-capture-inline">
    <label><input type="checkbox" role="switch" checked={value} disabled={busy} onChange={(event) => void change(event.target.checked)} />{desktopText('settingsTodoAutoCapture')}</label>
  </div>;
  return <div className="system-location-row"><span id="todo-auto-capture-label">{desktopText('settingsTodoAutoCapture')}</span><div className="system-location-field">
    <input type="checkbox" role="switch" aria-labelledby="todo-auto-capture-label" aria-describedby="todo-auto-capture-help" checked={value} disabled={busy} onChange={(event) => void change(event.target.checked)} />
    <span id="todo-auto-capture-help" className="muted">{desktopText('settingsTodoAutoCaptureHelp')}</span>
  </div></div>;
}
