import {
  CHAT_NOTES_BLOCK_TITLE, fenceQuotedText,
  type ChatNote, type ChatNotesAuthor, type ChatNotesChat, type ChatNotesVersionText, type ChatNotesView,
} from '@line-agent/contracts';
import { AgentPermissionError, ChatNotesError, type ChatNotesRepository, type ChatNotesWriteResult } from '@line-agent/database';
import type { ChatFolderStore } from './chat-folders.js';

const EMPTY_NOTE: ChatNote = { text: '', version: 0, updatedAt: null, author: null };

export interface ChatNotesDependencies {
  notes: Pick<ChatNotesRepository, 'current' | 'write' | 'listVersions' | 'getVersion'>;
  /** The chat folder of a chat (the same folder row and lineage rule as the chat folders). */
  folders: Required<ChatFolderStore>;
}

/**
 * The work note of a chat (docs/design/chat-work-notes.md). The tools, the notes window and the prompt of a chat job all use this one
 * service. A read never creates a chat folder; a write creates it when the chat has none.
 */
export class ChatNotesService {
  constructor(private readonly dependencies: ChatNotesDependencies) {}

  private async folderId(chat: ChatNotesChat): Promise<string | null> {
    return (await this.dependencies.folders.getChatFolderForConversation(chat.accountId, chat.chatType, chat.chatId))?.folderId ?? null;
  }

  /** The current note; version 0 with empty text when the chat has no note. */
  async read(chat: ChatNotesChat): Promise<ChatNote> {
    const folderId = await this.folderId(chat);
    return folderId ? this.dependencies.notes.current(folderId) : EMPTY_NOTE;
  }

  /** The current note and the kept versions, for the notes window. */
  async view(chat: ChatNotesChat): Promise<ChatNotesView> {
    const folderId = await this.folderId(chat);
    if (!folderId) return { note: EMPTY_NOTE, versions: [] };
    const [note, versions] = await Promise.all([this.dependencies.notes.current(folderId), this.dependencies.notes.listVersions(folderId)]);
    return { note, versions };
  }

  async version(chat: ChatNotesChat, version: number): Promise<ChatNotesVersionText | null> {
    const folderId = await this.folderId(chat);
    return folderId ? this.dependencies.notes.getVersion(folderId, version) : null;
  }

  /** Writes the next version. Throws ChatNotesError (TOO_LARGE, NO_FOLDER). A stale `baseVersion` gives `conflict` and writes nothing. */
  async write(chat: ChatNotesChat, input: { text: string; baseVersion: number; author: ChatNotesAuthor; jobId?: string }): Promise<ChatNotesWriteResult> {
    let folderId: string;
    try {
      folderId = (await this.dependencies.folders.ensureChatFolder(chat.accountId, chat.chatType, chat.chatId, input.author === 'admin' ? 'operator' : 'agent')).folderId;
    } catch (error) {
      if (error instanceof AgentPermissionError) throw new ChatNotesError('NO_FOLDER', 'The chat has no folder.');
      throw error;
    }
    return this.dependencies.notes.write({ folderId, text: input.text, baseVersion: input.baseVersion, author: input.author, ...(input.jobId ? { jobId: input.jobId } : {}) });
  }

  /** The data block for the prompt of a chat job; an empty string when the chat has no note. */
  async promptSection(chat: ChatNotesChat): Promise<string> {
    const note = await this.read(chat);
    if (note.version === 0 || note.text.trim() === '') return '';
    return `\n\n[LINEJS: ${CHAT_NOTES_BLOCK_TITLE}, version ${note.version}]\n${fenceQuotedText(note.text)}`;
  }
}
