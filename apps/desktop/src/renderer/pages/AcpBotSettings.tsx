import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ACP_BOT_IDLE_MINUTES, ACP_BOT_OFFERED_TOOL_NAMES, ACP_BOT_TURN_TIMEOUT_MINUTES, ACP_PERMISSION_KINDS, AcpBotSaveInputSchema,
  type AcpBotListItem, type AcpBotTestInfo, type AcpPermissionKind,
} from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { acpBotTextFor, type AcpBotCopyKey } from '../../desktop-acp-bot-copy.js';
import { useDesktopLocale, useSafeErrorText } from '../desktop-i18n.js';
import { useDialog } from './AgentExtensionsSettings.js';

type Text = (key: AcpBotCopyKey, values?: Record<string, unknown>) => string;

const KIND_LABEL: Record<AcpPermissionKind, AcpBotCopyKey> = {
  read: 'kindRead', edit: 'kindEdit', delete: 'kindDelete', move: 'kindMove', search: 'kindSearch',
  execute: 'kindExecute', think: 'kindThink', fetch: 'kindFetch', other: 'kindOther',
};
const APPROVAL_LABEL = { approved: 'approvalApproved', pending: 'approvalPending', rejected: 'approvalRejected' } as const satisfies Record<string, AcpBotCopyKey>;
const FIELD_ERROR = {
  name: 'errName', description: 'errDescription', command: 'errCommand', args: 'errArgs', cwd: 'errCwd', idleMinutes: 'errIdle', turnTimeoutMinutes: 'errTimeout',
} as const satisfies Record<string, AcpBotCopyKey>;
type FieldName = keyof typeof FIELD_ERROR;
const REFRESH_MS = 5000;

interface FormState {
  botId?: string; name: string; description: string; command: string; args: string; cwd: string;
  tools: string[]; kinds: AcpPermissionKind[]; idle: string; timeout: string; enabled: boolean;
}

function emptyForm(): FormState {
  return { name: '', description: '', command: '', args: '', cwd: '', tools: [], kinds: [], idle: String(ACP_BOT_IDLE_MINUTES.default), timeout: String(ACP_BOT_TURN_TIMEOUT_MINUTES.default), enabled: true };
}
function formFromBot(bot: AcpBotListItem): FormState {
  return {
    botId: bot.botId, name: bot.name, description: bot.description ?? '', command: bot.command, args: bot.args.join('\n'), cwd: bot.cwd,
    tools: [...bot.mcpToolScopes], kinds: [...bot.permissionAllow], idle: String(bot.idleMinutes), timeout: String(bot.turnTimeoutMinutes), enabled: bot.enabled,
  };
}
const splitArgs = (value: string): string[] => value.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.length > 0);
const toNumber = (value: string): number => (value.trim() === '' ? Number.NaN : Number(value));

/** Builds the save input from the form and checks it with the contract schema. */
function validateForm(form: FormState): { ok: true; input: ReturnType<typeof AcpBotSaveInputSchema.parse> } | { ok: false; errors: Partial<Record<FieldName, AcpBotCopyKey>> } {
  const candidate = {
    ...(form.botId ? { botId: form.botId } : {}),
    name: form.name, description: form.description.trim() === '' ? null : form.description, command: form.command.trim(), args: splitArgs(form.args), cwd: form.cwd.trim(),
    mcpToolScopes: form.tools, permissionAllow: form.kinds, idleMinutes: toNumber(form.idle), turnTimeoutMinutes: toNumber(form.timeout), enabled: form.enabled,
  };
  const parsed = AcpBotSaveInputSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, input: parsed.data };
  const errors: Partial<Record<FieldName, AcpBotCopyKey>> = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0];
    if (typeof field === 'string' && Object.hasOwn(FIELD_ERROR, field)) errors[field as FieldName] ??= FIELD_ERROR[field as FieldName];
  }
  if (Object.keys(errors).length === 0) errors.name = 'errForm';
  return { ok: false, errors };
}

function Switch({ checked, label, disabled, onChange }: { checked: boolean; label: string; disabled?: boolean; onChange?: (next: boolean) => void }) {
  return <button type="button" role="switch" className="schedule-switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange?.(!checked)}><span className="schedule-switch-thumb" aria-hidden="true" /></button>;
}

function baseCode(code: string): string { return code.split(':')[0] ?? code; }

// ---------------------------------------------------------------- content view (review and list detail)

interface ContentView {
  name: string; description: string | null; command: string; args: readonly string[]; cwd: string;
  mcpToolScopes: readonly string[]; permissionAllow: readonly AcpPermissionKind[];
}

function ContentDetails({ content, registeredBy, text }: { content: ContentView; registeredBy: string | null; text: Text }) {
  const none = text('noneValue');
  return <dl className="acp-bot-details">
    <dt>{text('fieldName')}</dt><dd>{content.name}</dd>
    <dt>{text('fieldDescription')}</dt><dd>{content.description ?? none}</dd>
    <dt>{text('fieldCommand')}</dt><dd><code>{content.command}</code></dd>
    <dt>{text('fieldArgs')}</dt><dd>{content.args.length === 0 ? none : <pre>{content.args.join('\n')}</pre>}</dd>
    <dt>{text('fieldCwd')}</dt><dd><code>{content.cwd}</code></dd>
    <dt>{text('fieldTools')}</dt><dd>{content.mcpToolScopes.length === 0 ? none : content.mcpToolScopes.join('、')}</dd>
    <dt>{text('fieldKinds')}</dt><dd>{content.permissionAllow.length === 0 ? none : content.permissionAllow.map((kind) => text(KIND_LABEL[kind])).join('、')}</dd>
    <dt>{text('colRegisteredBy')}</dt><dd>{registeredBy ?? text('registeredManual')}</dd>
  </dl>;
}

// ---------------------------------------------------------------- add / edit dialog

function BotDialog({ api, bot, text, onClose, onSaved }: {
  api: DesktopApi; bot: AcpBotListItem | null; text: Text; onClose: () => void; onSaved: () => void;
}) {
  const safeError = useSafeErrorText();
  const [form, setForm] = useState<FormState>(() => (bot ? formFromBot(bot) : emptyForm()));
  const [errors, setErrors] = useState<Partial<Record<FieldName, AcpBotCopyKey>>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ connected: boolean; errorCode: string | null; info: AcpBotTestInfo | null } | null>(null);
  const [testError, setTestError] = useState('');
  const dialog = useDialog(onClose, saving);
  const titleId = useId();
  const toolNames = useMemo(() => {
    const names: string[] = [...ACP_BOT_OFFERED_TOOL_NAMES];
    for (const extra of form.tools) if (!names.includes(extra)) names.push(extra);
    return names;
  }, [form.tools]);
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((current) => ({ ...current, [key]: value }));
  const toggle = <T extends string>(list: T[], item: T): T[] => (list.includes(item) ? list.filter((entry) => entry !== item) : [...list, item]);

  const runTest = async () => {
    if (typeof api.acpBotTest !== 'function') return;
    const command = form.command.trim(); const cwd = form.cwd.trim();
    const checked = validateForm({ ...form, name: form.name || 'test', description: '' });
    const next: Partial<Record<FieldName, AcpBotCopyKey>> = {};
    if (!checked.ok) for (const field of ['command', 'args', 'cwd'] as const) if (checked.errors[field]) next[field] = checked.errors[field];
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setTesting(true); setTest(null); setTestError('');
    try {
      const result = await api.acpBotTest({ command, args: splitArgs(form.args), cwd });
      if (result.type === 'acpBotTest') setTest({ connected: result.connected, errorCode: result.errorCode, info: result.info });
      else setTestError(safeError(result));
    } catch (error) { setTestError(safeError(error)); }
    setTesting(false);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || typeof api.acpBotSave !== 'function') return;
    const checked = validateForm(form);
    if (!checked.ok) { setErrors(checked.errors); return; }
    setErrors({}); setSaveError(''); setSaving(true);
    try {
      const result = await api.acpBotSave(checked.input);
      if (result.type === 'acpBotSave') { onSaved(); return; }
      setSaveError(safeError(result));
    } catch (error) { setSaveError(safeError(error)); }
    setSaving(false);
  };

  const fieldError = (field: FieldName) => errors[field] ? <p className="acp-bot-field-error" role="alert">{text(errors[field])}</p> : null;
  const yesNo = (value: boolean) => text(value ? 'yes' : 'no');

  return <div className="modal-scrim" onMouseDown={(event) => { if (!saving && event.target === event.currentTarget) onClose(); }}>
    <section ref={dialog.ref} className="modal acp-bot-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={dialog.onKeyDown}>
      <form onSubmit={(event) => void submit(event)} noValidate>
        <h3 id={titleId}>{bot ? text('editTitle') : text('addTitle')}</h3>
        <label>{text('fieldName')}<input value={form.name} maxLength={60} disabled={saving} aria-invalid={!!errors.name} onChange={(event) => set('name', event.target.value)} /></label>{fieldError('name')}
        <label>{text('fieldDescription')}<input value={form.description} maxLength={400} disabled={saving} aria-invalid={!!errors.description} onChange={(event) => set('description', event.target.value)} /></label>{fieldError('description')}
        <label>{text('fieldCommand')}<input value={form.command} disabled={saving} aria-invalid={!!errors.command} placeholder="C:\Program Files\nodejs\node.exe" onChange={(event) => set('command', event.target.value)} /></label>
        <p className="muted">{text('fieldCommandHelp')}</p>{fieldError('command')}
        <label>{text('fieldArgs')}<textarea rows={3} value={form.args} disabled={saving} aria-invalid={!!errors.args} onChange={(event) => set('args', event.target.value)} /></label>{fieldError('args')}
        <label>{text('fieldCwd')}<input value={form.cwd} disabled={saving} aria-invalid={!!errors.cwd} placeholder="D:\Projects\bot" onChange={(event) => set('cwd', event.target.value)} /></label>{fieldError('cwd')}
        <fieldset className="acp-bot-checks" disabled={saving}><legend>{text('fieldTools')}</legend>
          <div className="acp-bot-check-grid acp-bot-tool-grid">{toolNames.map((name) => <label key={name} className="acp-bot-check"><input type="checkbox" checked={form.tools.includes(name)} onChange={() => set('tools', toggle(form.tools, name))} /><code>{name}</code></label>)}</div>
        </fieldset>
        <fieldset className="acp-bot-checks" disabled={saving}><legend>{text('fieldKinds')}</legend>
          <div className="acp-bot-check-grid">{ACP_PERMISSION_KINDS.map((kind) => <label key={kind} className="acp-bot-check"><input type="checkbox" checked={form.kinds.includes(kind)} onChange={() => set('kinds', toggle(form.kinds, kind))} />{text(KIND_LABEL[kind])}</label>)}</div>
          <p className="muted">{text('fieldKindsHelp')}</p>
        </fieldset>
        <div className="acp-bot-number-row">
          <label className="field">{text('fieldIdle')}<input type="number" inputMode="numeric" min={ACP_BOT_IDLE_MINUTES.min} max={ACP_BOT_IDLE_MINUTES.max} step={1} value={form.idle} disabled={saving} aria-invalid={!!errors.idleMinutes} onChange={(event) => set('idle', event.target.value)} /></label>
          <label className="field">{text('fieldTimeout')}<input type="number" inputMode="numeric" min={ACP_BOT_TURN_TIMEOUT_MINUTES.min} max={ACP_BOT_TURN_TIMEOUT_MINUTES.max} step={1} value={form.timeout} disabled={saving} aria-invalid={!!errors.turnTimeoutMinutes} onChange={(event) => set('timeout', event.target.value)} /></label>
        </div>{fieldError('idleMinutes')}{fieldError('turnTimeoutMinutes')}
        <div className="acp-bot-switch-row"><span>{text('fieldEnabled')}</span><Switch checked={form.enabled} label={text('fieldEnabled')} disabled={saving} onChange={(next) => set('enabled', next)} /></div>
        <div className="acp-bot-test">
          <button type="button" disabled={saving || testing || typeof api.acpBotTest !== 'function'} onClick={() => void runTest()}>{testing ? text('testing') : text('testConnection')}</button>
          {testError && <p role="alert">{testError}</p>}
          {test && <div role="status" className="acp-bot-test-result">
            <p>{test.connected ? text('testOk') : `${text('testFailed')}${test.errorCode ? ` ${safeError({ code: baseCode(test.errorCode) }, test.errorCode)}` : ''}`}</p>
            {test.connected && test.info && <dl className="acp-bot-details">
              <dt>{text('testAgentName')}</dt><dd>{test.info.agentName ?? text('unknown')}</dd>
              <dt>{text('testAgentVersion')}</dt><dd>{test.info.agentVersion ?? text('unknown')}</dd>
              <dt>{text('testLoadSession')}</dt><dd>{yesNo(test.info.loadSession)}</dd>
              <dt>{text('testImage')}</dt><dd>{yesNo(test.info.imageSupported)}</dd>
              <dt>{text('testAuth')}</dt><dd>{yesNo(test.info.authMethods.length > 0)}</dd>
            </dl>}
          </div>}
        </div>
        {saveError && <p role="alert">{saveError}</p>}
        <div className="modal-actions"><button type="button" disabled={saving} onClick={onClose}>{text('cancel')}</button><button className="primary" type="submit" disabled={saving}>{saving ? text('saving') : text('save')}</button></div>
      </form>
    </section>
  </div>;
}

// ---------------------------------------------------------------- delete confirmation

function DeleteDialog({ bot, text, busy, error, onCancel, onConfirm }: { bot: AcpBotListItem; text: Text; busy: boolean; error: string; onCancel: () => void; onConfirm: () => void }) {
  const dialog = useDialog(onCancel, busy);
  const titleId = useId();
  return <div className="modal-scrim" onMouseDown={(event) => { if (!busy && event.target === event.currentTarget) onCancel(); }}>
    <section ref={dialog.ref} className="modal acp-bot-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={dialog.onKeyDown}>
      <h3 id={titleId}>{text('deleteTitle', { arg0: bot.name })}</h3>
      <p>{text('deleteBody')}</p>
      {error && <p role="alert">{error}</p>}
      <div className="modal-actions"><button type="button" data-autofocus disabled={busy} onClick={onCancel}>{text('cancel')}</button><button className="danger" type="button" disabled={busy} onClick={onConfirm}>{text('delete')}</button></div>
    </section>
  </div>;
}

// ---------------------------------------------------------------- page

export function AcpBotSettings({ api }: { api: DesktopApi }) {
  const locale = useDesktopLocale();
  const text: Text = useCallback((key, values) => acpBotTextFor(locale, key, values), [locale]);
  const safeError = useSafeErrorText();
  const [bots, setBots] = useState<AcpBotListItem[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [message, setMessage] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'edit'; bot: AcpBotListItem | null } | { kind: 'delete'; bot: AcpBotListItem } | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const mounted = useRef(true);
  const headingId = useId();

  const load = useCallback(async () => {
    if (typeof api.acpBotList !== 'function') return;
    try {
      const result = await api.acpBotList();
      if (!mounted.current) return;
      if (result.type === 'acpBotList') { setBots(result.bots); setLoadFailed(false); } else setLoadFailed(true);
    } catch { if (mounted.current) setLoadFailed(true); }
  }, [api]);
  useEffect(() => {
    mounted.current = true;
    void load();
    const timer = setInterval(() => { void load(); }, REFRESH_MS);
    return () => { mounted.current = false; clearInterval(timer); };
  }, [load]);

  const act = async (bot: AcpBotListItem, run: () => Promise<{ type: string } | undefined>, expected: string) => {
    setBusyId(bot.botId); setMessage('');
    try {
      const result = await run();
      if (result && result.type !== expected) setMessage(safeError(result));
    } catch (error) { setMessage(safeError(error)); }
    if (mounted.current) { setBusyId(null); await load(); }
  };
  const approve = (bot: AcpBotListItem) => typeof api.acpBotApprove === 'function' ? act(bot, () => api.acpBotApprove!(bot.botId), 'acpBotApprove') : undefined;
  const reject = (bot: AcpBotListItem) => typeof api.acpBotReject === 'function' ? act(bot, () => api.acpBotReject!(bot.botId), 'acpBotReject') : undefined;
  const stop = (bot: AcpBotListItem) => typeof api.acpBotStop === 'function' ? act(bot, () => api.acpBotStop!(bot.botId), 'acpBotStop') : undefined;
  const confirmDelete = async (bot: AcpBotListItem) => {
    if (typeof api.acpBotDelete !== 'function') return;
    setBusyId(bot.botId); setDeleteError('');
    try {
      const result = await api.acpBotDelete(bot.botId);
      if (result.type === 'acpBotDelete') { setDialog(null); await load(); }
      else setDeleteError(safeError(result));
    } catch (error) { setDeleteError(safeError(error)); }
    if (mounted.current) setBusyId(null);
  };

  const stateText = (bot: AcpBotListItem): string => {
    const { state, errorCode } = bot.runtime;
    if (state === 'error') return text('stateError', { arg0: errorCode ? safeError({ code: baseCode(errorCode) }) : '' }).trim();
    return text(state === 'running' ? 'stateRunning' : state === 'idle' ? 'stateIdle' : 'stateStopped');
  };

  return <section className="panel acp-bot-settings" aria-labelledby={headingId}>
    <div className="panel-top">
      <div><h2 id={headingId}>{text('heading')}</h2><p className="muted">{text('note')}</p></div>
      <button className="primary" onClick={() => setDialog({ kind: 'edit', bot: null })}>{text('add')}</button>
    </div>
    {message && <p role="alert">{message}</p>}
    {loadFailed && <p role="alert">{text('loadFailed')} <button onClick={() => void load()}>{text('retry')}</button></p>}
    {bots === null && !loadFailed && <p role="status">{text('loading')}</p>}
    {bots?.length === 0 && <p className="muted">{text('empty')}</p>}
    {bots && bots.length > 0 && <ul className="acp-bot-list" aria-label={text('listLabel')}>
      {bots.map((bot) => {
        const needsReview = bot.approval === 'pending' || bot.pendingChange !== null;
        const busy = busyId === bot.botId;
        const running = bot.runtime.state === 'running';
        return <li key={bot.botId} className="acp-bot-row">
          <div className="acp-bot-row-head">
            <strong className="acp-bot-name">{bot.name}</strong>
            <span className="badge">{text(APPROVAL_LABEL[bot.approval])}</span>
            {bot.pendingChange && <span className="badge acp-bot-change-badge">{text('changePending')}</span>}
            <span className="badge">{text(bot.enabled ? 'enabledOn' : 'enabledOff')}</span>
            <span className="badge">{stateText(bot)}</span>
            {bot.runtime.queuedTurns > 0 && <span className="badge">{text('queuedCount', { arg0: bot.runtime.queuedTurns })}</span>}
            {bot.runtime.openPermissionRequests > 0 && <span className="badge">{text('permissionCount', { arg0: bot.runtime.openPermissionRequests })}</span>}
            <span className="muted acp-bot-registrant">{text('colRegisteredBy')}: {bot.registeredBy ?? text('registeredManual')}</span>
            <span className="acp-bot-row-actions">
              {running && <button disabled={busy || typeof api.acpBotStop !== 'function'} aria-label={text('stopBot', { arg0: bot.name })} onClick={() => void stop(bot)}>{text('stop')}</button>}
              <button disabled={busy} aria-label={text('editBot', { arg0: bot.name })} onClick={() => setDialog({ kind: 'edit', bot })}>{text('edit')}</button>
              <button disabled={busy} aria-label={text('deleteBot', { arg0: bot.name })} onClick={() => { setDeleteError(''); setDialog({ kind: 'delete', bot }); }}>{text('delete')}</button>
            </span>
          </div>
          {needsReview && <div className="acp-bot-review">
            {bot.approval === 'pending' && <><h3>{text('reviewTitle')}</h3><ContentDetails content={bot} registeredBy={bot.registeredBy} text={text} /></>}
            {bot.pendingChange && <><h3>{text('changeTitle')}</h3><ContentDetails content={bot.pendingChange} registeredBy={bot.registeredBy} text={text} /></>}
            <div className="acp-bot-review-actions">
              <button className="primary" disabled={busy} onClick={() => void approve(bot)}>{text('approve')}</button>
              <button disabled={busy} onClick={() => void reject(bot)}>{text('reject')}</button>
            </div>
          </div>}
        </li>;
      })}
    </ul>}
    {dialog?.kind === 'edit' && <BotDialog api={api} bot={dialog.bot} text={text} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); void load(); }} />}
    {dialog?.kind === 'delete' && <DeleteDialog bot={dialog.bot} text={text} busy={busyId === dialog.bot.botId} error={deleteError} onCancel={() => setDialog(null)} onConfirm={() => void confirmDelete(dialog.bot)} />}
  </section>;
}
