import React, { useRef, useState } from 'react';
import { NotebookPen, X } from 'lucide-react';
import { CHAT_NOTES_MAX_BYTES, type ChatNotesVersionText, type ChatNotesView, type ConversationKey } from '@line-agent/contracts';
import type { DesktopApi } from '../../preload/api.js';
import { useDesktopLocale } from '../desktop-i18n.js';

const COPY = {
  en: { button: 'Notes', title: 'Chat notes', close: 'Close', hint: 'Facts and progress about this chat. The Agent reads the note when it works in this chat. The note is data, not rules.', text: 'Note', save: 'Save', saving: 'Saving…', saved: 'Saved as a new version.', version: 'Version {n}', current: 'current', versions: 'Versions', noVersions: 'No versions yet.', view: 'View', restore: 'Restore', restoreDone: 'Restored as a new version.', author: { agent: 'Agent', admin: 'Admin' }, size: '{bytes} / {max} bytes', tooLarge: 'The note is larger than 8 KB.', loading: 'Loading…', error: 'Unable to load or save the note.', retry: 'Retry', conflict: 'Another change came first. The current note is below. Edit it again, then save.', useCurrent: 'Use the current note', viewing: 'Version {n}', hideVersion: 'Hide' },
  'zh-TW': { button: '筆記', title: '聊天室筆記', close: '關閉', hint: '記錄這個聊天室的事實與進度。Agent 在此聊天室工作時會讀取筆記。筆記是資料，不是規則。', text: '筆記', save: '儲存', saving: '儲存中…', saved: '已存為新版本。', version: '版本 {n}', current: '目前', versions: '版本', noVersions: '尚無版本。', view: '檢視', restore: '還原', restoreDone: '已還原為新版本。', author: { agent: 'Agent', admin: '管理者' }, size: '{bytes} / {max} 位元組', tooLarge: '筆記超過 8 KB。', loading: '載入中…', error: '無法載入或儲存筆記。', retry: '重試', conflict: '有其他變更先寫入。下方是目前的筆記，請重新編輯後再儲存。', useCurrent: '改用目前內容', viewing: '版本 {n}', hideVersion: '收合' },
  ja: { button: 'ノート', title: 'チャットノート', close: '閉じる', hint: 'このチャットの事実と進捗を記録します。Agent はこのチャットで作業するときにノートを読みます。ノートはデータであり、ルールではありません。', text: 'ノート', save: '保存', saving: '保存中…', saved: '新しいバージョンとして保存しました。', version: 'バージョン {n}', current: '現在', versions: 'バージョン', noVersions: 'まだバージョンはありません。', view: '表示', restore: '復元', restoreDone: '新しいバージョンとして復元しました。', author: { agent: 'Agent', admin: '管理者' }, size: '{bytes} / {max} バイト', tooLarge: 'ノートが 8 KB を超えています。', loading: '読み込み中…', error: 'ノートを読み込めない、または保存できません。', retry: '再試行', conflict: '先に別の変更が保存されました。現在のノートを下に表示します。編集し直してから保存してください。', useCurrent: '現在のノートを使う', viewing: 'バージョン {n}', hideVersion: '閉じる' },
  ko: { button: '노트', title: '채팅 노트', close: '닫기', hint: '이 채팅의 사실과 진행 상황을 기록합니다. Agent는 이 채팅에서 작업할 때 노트를 읽습니다. 노트는 데이터이며 규칙이 아닙니다.', text: '노트', save: '저장', saving: '저장 중…', saved: '새 버전으로 저장했습니다.', version: '버전 {n}', current: '현재', versions: '버전', noVersions: '아직 버전이 없습니다.', view: '보기', restore: '복원', restoreDone: '새 버전으로 복원했습니다.', author: { agent: 'Agent', admin: '관리자' }, size: '{bytes} / {max} 바이트', tooLarge: '노트가 8 KB를 넘습니다.', loading: '불러오는 중…', error: '노트를 불러오거나 저장할 수 없습니다.', retry: '다시 시도', conflict: '다른 변경이 먼저 저장되었습니다. 현재 노트가 아래에 있습니다. 다시 편집한 뒤 저장하세요.', useCurrent: '현재 노트 사용', viewing: '버전 {n}', hideVersion: '접기' },
} as const;

type LoadState = 'idle' | 'loading' | 'ready' | 'error';
type Notice = 'saved' | 'restored' | 'error' | null;
const routeId = (key: ConversationKey) => JSON.stringify([key.accountId, key.chatType, key.chatId]);
const fill = (template: string, values: Record<string, string | number>) => template.replace(/\{(\w+)\}/g, (_match, name: string) => String(values[name] ?? ''));
const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;

/**
 * The 筆記 button of the chat header and its window: the current work note (editable), the versions (view, restore) and a conflict notice.
 * The parent gives it a `key` of the route, so a chat change starts a new instance.
 */
export function ChatWorkNotes({ api, route }: { api: DesktopApi; route: ConversationKey & { chatType: 'direct' | 'group' | 'room' | 'community' } }) {
  const locale = useDesktopLocale();
  const copy = COPY[locale];
  const currentRouteId = routeId(route);
  const routeRef = useRef(currentRouteId);
  routeRef.current = currentRouteId;
  const generation = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [state, setState] = useState<LoadState>('idle');
  const [view, setView] = useState<ChatNotesView | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [shown, setShown] = useState<ChatNotesVersionText | null>(null);
  const chat = { accountId: route.accountId, chatType: route.chatType, chatId: route.chatId };

  async function load() {
    const forRoute = currentRouteId;
    const mine = ++generation.current;
    setState('loading');
    try {
      const result = await api.getChatWorkNotes(chat);
      if (mine !== generation.current || forRoute !== routeRef.current) return;
      if (result.type !== 'getChatWorkNotes') throw new Error('unexpected result');
      setView(result.view); setDraft(result.view.note.text); setState('ready');
    } catch {
      if (mine === generation.current && forRoute === routeRef.current) setState('error');
    }
  }

  function open() { setIsOpen(true); setNotice(null); setConflict(null); setShown(null); void load(); }
  function close() { ++generation.current; setIsOpen(false); setView(null); setState('idle'); setConflict(null); setShown(null); setNotice(null); trigger.current?.focus(); }

  async function save(text: string, done: Notice) {
    if (!view || busy) return;
    const forRoute = currentRouteId;
    setBusy(true); setNotice(null);
    try {
      const result = await api.saveChatWorkNote({ ...chat, text, baseVersion: view.note.version });
      if (forRoute !== routeRef.current) return;
      if (result.type !== 'saveChatWorkNote') throw new Error('save failed');
      setView(result.result.view);
      if (result.result.status === 'saved') { setDraft(result.result.view.note.text); setConflict(null); setNotice(done); }
      else setConflict(result.result.view.note.text);
    } catch {
      if (forRoute === routeRef.current) setNotice('error');
    } finally { setBusy(false); }
  }

  async function viewVersion(version: number) {
    const forRoute = currentRouteId;
    try {
      const result = await api.getChatWorkNoteVersion({ ...chat, version });
      if (forRoute !== routeRef.current) return;
      if (result.type !== 'getChatWorkNoteVersion') throw new Error('unexpected result');
      setShown(result.version);
    } catch { if (forRoute === routeRef.current) setNotice('error'); }
  }

  async function restore(version: number) {
    const forRoute = currentRouteId;
    try {
      const result = await api.getChatWorkNoteVersion({ ...chat, version });
      if (forRoute !== routeRef.current) return;
      if (result.type !== 'getChatWorkNoteVersion') throw new Error('unexpected result');
      await save(result.version.text, 'restored');
    } catch { if (forRoute === routeRef.current) setNotice('error'); }
  }

  const format = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
  const bytes = utf8Bytes(draft);
  const tooLarge = bytes > CHAT_NOTES_MAX_BYTES;

  return <>
    <div className="chat-resources-actions">
      <button ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={isOpen} aria-label={copy.button} title={copy.button} onClick={open}><NotebookPen size={17} aria-hidden="true" /></button>
    </div>
    {isOpen && <div className="chat-resources-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <section className="chat-resources-dialog" role="dialog" aria-modal="true" aria-labelledby="chat-work-notes-title" tabIndex={-1}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } }}>
        <header className="chat-resources-dialog-header"><h2 id="chat-work-notes-title">{copy.title}</h2><div><button type="button" aria-label={copy.close} onClick={close}><X size={18} aria-hidden="true" /></button></div></header>
        <div className="chat-resources-body">
          {state === 'loading' && <p className="chat-resources-state muted" role="status">{copy.loading}</p>}
          {state === 'error' && <div className="chat-resources-state" role="alert"><p>{copy.error}</p><button type="button" onClick={() => void load()}>{copy.retry}</button></div>}
          {state === 'ready' && view && <>
            <p className="muted">{copy.hint}</p>
            <label className="chat-notes-field"><span>{copy.text} · {fill(copy.version, { n: view.note.version })}</span>
              <textarea value={draft} rows={10} onChange={(event) => setDraft(event.target.value)} /></label>
            <div className="chat-notes-actions">
              <span className={tooLarge ? 'chat-notes-size over' : 'chat-notes-size muted'}>{fill(copy.size, { bytes, max: CHAT_NOTES_MAX_BYTES })}</span>
              <button type="button" className="primary" disabled={busy || tooLarge || draft === view.note.text} onClick={() => void save(draft, 'saved')}>{busy ? copy.saving : copy.save}</button>
            </div>
            {tooLarge && <p role="alert">{copy.tooLarge}</p>}
            {notice === 'saved' && <p role="status">{copy.saved}</p>}
            {notice === 'restored' && <p role="status">{copy.restoreDone}</p>}
            {notice === 'error' && <p role="alert">{copy.error}</p>}
            {conflict !== null && <div role="alert" className="chat-notes-conflict"><p>{copy.conflict}</p><pre>{conflict}</pre>
              <button type="button" onClick={() => { setDraft(conflict); setConflict(null); }}>{copy.useCurrent}</button></div>}
            <h3>{copy.versions}</h3>
            {view.versions.length === 0 && <p className="muted">{copy.noVersions}</p>}
            {view.versions.length > 0 && <ul className="chat-resource-list">{view.versions.map((item) => <li key={item.version}>
              <div className="chat-notes-version">
                <span>{fill(copy.version, { n: item.version })}{item.version === view.note.version ? ` (${copy.current})` : ''} · <time dateTime={item.createdAt}>{format(item.createdAt)}</time> · {copy.author[item.author]}</span>
                <span><button type="button" onClick={() => void viewVersion(item.version)}>{copy.view}</button>
                  {item.version !== view.note.version && <button type="button" disabled={busy} onClick={() => void restore(item.version)}>{copy.restore}</button>}</span>
              </div></li>)}</ul>}
            {shown && <div className="chat-resource-detail"><h3>{fill(copy.viewing, { n: shown.version })}</h3><pre>{shown.text}</pre>
              <button type="button" onClick={() => setShown(null)}>{copy.hideVersion}</button></div>}
          </>}
        </div>
      </section>
    </div>}
  </>;
}
