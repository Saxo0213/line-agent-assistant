import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { IpcResult, ProjectFolderEntry, ProjectFolderMode } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { projectFoldersTextFor, type ProjectFoldersCopyKey } from '../../desktop-project-folders-copy.js';
import { useDesktopLocale } from '../desktop-i18n.js';
import { useDialog } from './AgentExtensionsSettings.js';

export type OwnedChatType = 'direct' | 'group' | 'room' | 'community';
export type ProjectFolderRoute = { accountId: string; chatType: OwnedChatType; chatId: string };
type Message = { kind: 'notice' | 'error'; text: string };

const ERROR_TEXT: Record<string, ProjectFoldersCopyKey> = {
  PROJECT_FOLDER_NOT_ABSOLUTE: 'errNotAbsolute',
  PROJECT_FOLDER_NOT_FOUND: 'errNotFound',
  PROJECT_FOLDER_FORBIDDEN: 'errForbidden',
  PROJECT_FOLDER_UNSUPPORTED_CHARS: 'errUnsupportedChars',
  PROJECT_FOLDER_ACCOUNT_INVALID: 'errAccount',
  PROJECT_FOLDER_PICKER_UNAVAILABLE: 'errPicker',
};

/** The access (project) folders of one chat: list, add, change mode, remove. Used by Settings → 資料夾 and by the chat header dialog. */
export function ProjectFoldersPanel({ api, route }: { api: DesktopApi; route: ProjectFolderRoute }) {
  const locale = useDesktopLocale();
  const text = useCallback((key: ProjectFoldersCopyKey, values?: Record<string, unknown>) => projectFoldersTextFor(locale, key, values), [locale]);
  const { accountId, chatType, chatId } = route;
  const [folders, setFolders] = useState<ProjectFolderEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  // The folder that the picker returned. The confirm dialog is open while this is set.
  const [candidate, setCandidate] = useState<string | null>(null);
  const [candidateMode, setCandidateMode] = useState<ProjectFolderMode>('READ');
  const [candidateError, setCandidateError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const errorText = useCallback((result: IpcResult | null): string => {
    const key = result?.type === 'error' ? ERROR_TEXT[result.code] : undefined;
    return text(key ?? 'errGeneric');
  }, [text]);

  const load = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true); setLoadFailed(false);
    try {
      const result = await api.listProjectFolders({ accountId, chatType, chatId });
      if (seq !== requestSeq.current) return;
      if (result.type !== 'listProjectFolders') { setFolders(null); setLoadFailed(true); setMessage({ kind: 'error', text: errorText(result) }); return; }
      setFolders(result.folders);
    } catch {
      if (seq === requestSeq.current) { setFolders(null); setLoadFailed(true); }
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [accountId, api, chatId, chatType, errorText]);

  // Load when the panel mounts and when the chat changes. A title change does not reload.
  useEffect(() => {
    setMessage(null); setCandidate(null); setFolders(null); setLoadFailed(false);
    void load();
    return () => { requestSeq.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, chatType, chatId]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setMessage(null);
    try { await action(); } catch { setMessage({ kind: 'error', text: text('errGeneric') }); } finally { setBusy(false); }
  }

  // Bind the folder, then show the notice. Returns an error text, or null when the bind worked.
  const bindNow = async (path: string, mode: ProjectFolderMode): Promise<string | null> => {
    const result = await api.bindProjectFolder({ accountId, chatType, chatId, path, mode });
    if (result.type !== 'bindProjectFolder') return errorText(result);
    const added = mode === 'READ_WRITE' ? 'addedReadWrite' : 'added';
    setMessage({ kind: 'notice', text: result.status === 'created' ? text(added, { arg0: path }) : text(result.status === 'updated' ? 'modeChanged' : 'unchanged') });
    await load();
    return null;
  };

  // The picker only chooses a path. The confirm dialog binds it.
  const pick = () => run(async () => {
    const result = await api.chooseProjectFolder();
    if (result.type === 'chooseProjectFolder') { if (result.path) { setCandidateMode('READ'); setCandidateError(null); setCandidate(result.path); } return; }
    setMessage({ kind: 'error', text: errorText(result) });
  });

  const bind = (path: string, mode: ProjectFolderMode) => run(async () => {
    const error = await bindNow(path, mode);
    if (error) setMessage({ kind: 'error', text: error });
  });

  // The dialog stays open on an error and shows it inside the dialog.
  const confirmCandidate = async () => {
    if (busy || candidate === null) return;
    setBusy(true); setCandidateError(null);
    try {
      const error = await bindNow(candidate, candidateMode);
      if (error) setCandidateError(error); else setCandidate(null);
    } catch { setCandidateError(text('errGeneric')); } finally { setBusy(false); }
  };

  const remove = (path: string) => run(async () => {
    if (!window.confirm(text('removeConfirm', { arg0: path }))) return;
    const result = await api.unbindProjectFolder({ accountId, chatType, chatId, path });
    if (result.type !== 'unbindProjectFolder') { setMessage({ kind: 'error', text: errorText(result) }); return; }
    setMessage({ kind: 'notice', text: text(result.removed ? 'removed' : 'alreadyRemoved') });
    await load();
  });

  const modeText = (mode: ProjectFolderMode) => text(mode === 'READ_WRITE' ? 'modeReadWrite' : 'modeRead');
  const modeSelect = (label: string, value: ProjectFolderMode, onChange: (mode: ProjectFolderMode) => void) =>
    <select aria-label={label} value={value} disabled={busy} onChange={(event) => onChange(event.target.value as ProjectFolderMode)}>
      <option value="READ">{modeText('READ')}</option>
      <option value="READ_WRITE">{modeText('READ_WRITE')}</option>
    </select>;

  return <div className="project-folders">
    <div className="perm-message-slot">{message && <div className={message.kind === 'error' ? 'error-banner' : 'inline-notice'} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</div>}</div>
    {loading && folders === null && <p className="project-folders-note" role="status">{text('loading')}</p>}
    {loadFailed && <p className="project-folders-note" role="alert">{text('loadFailed')} <button type="button" onClick={() => void load()}>{text('retry')}</button></p>}
    {folders !== null && <>
      <div className="project-folders-toolbar"><p className="project-folders-count" role="status">{text('count', { arg0: folders.length })}</p>
        <button type="button" className="primary" disabled={busy} onClick={() => void pick()}>{busy ? text('pickerBusy') : text('add')}</button></div>
      {folders.length === 0 ? <p className="project-folders-note" role="status">{text('empty')}</p> : <div className="conversation-help-table-wrap project-folders-table"><table aria-label={text('listLabel')}>
        <thead><tr><th scope="col" className="project-folders-col-path">{text('colPath')}</th><th scope="col" className="project-folders-col-mode">{text('colMode')}</th><th scope="col" className="project-folders-col-action">{text('colAction')}</th></tr></thead>
        <tbody>{folders.map((folder) => <tr key={folder.path}>
          <td className="project-folders-col-path"><code title={folder.path}>{folder.path}</code></td>
          <td className="project-folders-col-mode">{modeSelect(text('modeFor', { arg0: folder.path }), folder.mode, (mode) => { if (mode !== folder.mode) void bind(folder.path, mode); })}</td>
          <td className="project-folders-col-action"><button type="button" disabled={busy} aria-label={text('removeFor', { arg0: folder.path })} onClick={() => void remove(folder.path)}>{text('remove')}</button></td>
        </tr>)}</tbody>
      </table></div>}
    </>}
    {candidate !== null && <ConfirmDialog path={candidate} mode={candidateMode} busy={busy} error={candidateError} text={text} modeSelect={modeSelect}
      onMode={setCandidateMode} onConfirm={() => void confirmCandidate()} onClose={() => setCandidate(null)} />}
  </div>;
}

type ConfirmDialogProps = {
  path: string; mode: ProjectFolderMode; busy: boolean; error: string | null;
  text: (key: ProjectFoldersCopyKey, values?: Record<string, unknown>) => string;
  modeSelect: (label: string, value: ProjectFolderMode, onChange: (mode: ProjectFolderMode) => void) => React.ReactElement;
  onMode: (mode: ProjectFolderMode) => void; onConfirm: () => void; onClose: () => void;
};

/** Confirm dialog of a new folder: same conventions as the other app dialogs (focus on open, Esc and Cancel close it). */
function ConfirmDialog({ path, mode, busy, error, text, modeSelect, onMode, onConfirm, onClose }: ConfirmDialogProps) {
  const dialog = useDialog(onClose, busy);
  const heading = useId(); const body = useId();
  return <div className="modal-scrim" onMouseDown={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}>
    <section ref={dialog.ref} className="modal" role="alertdialog" aria-modal="true" aria-labelledby={heading} aria-describedby={body} onKeyDown={dialog.onKeyDown}>
      <h2 id={heading}>{text('confirmTitle')}</h2>
      <p id={body} className="project-folders-confirm-path">{path}</p>
      <div className="project-folders-confirm-mode"><span>{text('colMode')}</span>{modeSelect(text('modeFor', { arg0: path }), mode, onMode)}</div>
      {error && <p role="alert" className="schedule-error">{error}</p>}
      <div className="modal-actions">
        <button type="button" disabled={busy} onClick={onClose}>{text('cancel')}</button>
        <button type="button" className="primary" data-autofocus disabled={busy} onClick={onConfirm}>{text('confirm')}</button>
      </div>
    </section>
  </div>;
}
