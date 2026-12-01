import React, { useEffect, useState } from 'react';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopText, useSafeErrorText } from '../desktop-i18n.js';

/** The one switch that lets the Agent account add friends from a chat. It is off by default. */
export function AddFriendBasisSwitch({ api, enabled, onStatus }: {
  api: DesktopApi;
  enabled: boolean;
  onStatus?: (message: string) => void;
}) {
  const desktopText = useDesktopText();
  const safeErrorText = useSafeErrorText();
  const [value, setValue] = useState(enabled);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setValue(enabled); }, [enabled]);
  async function change(next: boolean) {
    if (busy || !api.setLineAddFriendBasis) return;
    setBusy(true);
    try {
      const result = await api.setLineAddFriendBasis(next);
      if (result.ok) setValue(next);
      else onStatus?.(safeErrorText(result, desktopText('acctSrcActionFailed')));
    } catch {
      onStatus?.(desktopText('acctSrcActionFailed'));
    } finally { setBusy(false); }
  }
  return <div className="agent-setting-section add-friend-basis-setting">
    <label><input type="checkbox" role="switch" checked={value} disabled={busy} onChange={(event) => void change(event.target.checked)} /> {desktopText('settingsAddFriendBasis')}</label>
    <p className="muted">{desktopText('settingsAddFriendBasisHelp')}</p>
  </div>;
}
