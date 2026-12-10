import type { Pool } from 'pg';
import type { AccountRepository, AgentRepository, AttachmentStorageRepository, MessageRepository } from '@line-agent/database';
import {
  bridgeNativeEnvelope, nativeMessageText, parseLineStickerDescriptor,
  CONVERSATION_PICTURE_SQL, NAME_RESOLUTION_GROUP_COLUMNS, nativeReactions, ownMessageSql, PEER_CONTACT_JOIN, SENDER_CONTACT_JOIN, SENDER_NAME_SQL, SENDER_PICTURE_SQL, conversationPictureSql, senderNameSql, senderPictureSql,
} from '@line-agent/database';
import { ATTACHMENT_BLOCK_REASONS, isAttachmentBlockReason, isWritableChatType } from '@line-agent/contracts';
import type { ConversationKey } from '@line-agent/contracts';
import type { DesktopServiceFacade, TimelineMessage, WorkRecord } from '../../service-facade.js';
import { FRIEND_LIST_LIMIT, MESSAGE_READER_LIMIT } from '../../../desktop-protocol.js';
import { boundedSticonRawSql, projectSticons } from '../../sticon-projection.js';
import type { LineMediaService } from '../../line-media.js';
import type { ChatResourceArchiveService } from '../../services/chat-resources.js';
import type { AgentLineSendService } from '../../services/agent-line-send-service.js';
import { kindPreview } from '../../services/health-service.js';
import { systemActivityResult, systemErrorsResult } from '../../services/system-records.js';

const REPLY_SENDER_NAME_SQL = senderNameSql({ m: 'qm', la: 'qla', c: 'qc', cm: 'qcm',
  senderContact: 'quoted_sender_contact', peerContact: 'quoted_peer_contact' });
const REPLY_SENDER_PICTURE_SQL = senderPictureSql({ m: 'qm', la: 'qla', c: 'qc', cm: 'qcm',
  senderContact: 'quoted_sender_contact', peerContact: 'quoted_peer_contact' });

export interface FacadeReadsDeps {
  options: { pool: Pool };
  messages: MessageRepository;
  accounts: Pick<AccountRepository, 'resolveCapabilities' | 'getControlState'>;
  agents: Pick<AgentRepository, 'listLineJobStatus'>;
  chatResources: ChatResourceArchiveService;
  attachmentStorage: AttachmentStorageRepository;
  agentLineSend: Pick<AgentLineSendService, 'hasPending'>;
  /** The single-flight read of the system snapshot. */
  systemSnapshot: () => Promise<{
    audit: Parameters<typeof systemActivityResult>[0];
    attachments: Parameters<typeof systemActivityResult>[1];
    terminalAttachments: Parameters<typeof systemErrorsResult>[1];
  }>;
  /** A hoisted function declaration of the facade. */
  monitorAliasedStatuses: (key: ConversationKey, messageIds: readonly string[]) => Promise<Array<{ messageId: string; jobId: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'; revision: string }>>;
  runtimeSettings: { get(key: 'conversationSettings'): { attachmentAutoAttemptLimit: number } };
  /** Late-bound: the LINE media service is created after the facade starts. */
  lineMedia: () => Pick<LineMediaService, 'handle' | 'sticonSource' | 'stickerSource' | 'attachmentSource' | 'albumPhotoSource' | 'avatarSource'>;
}

type FacadeReadKeys = 'handleLineMedia' | 'listMessages' | 'listChatNotes' | 'getChatNote' | 'listChatAlbums' | 'listChatAlbumPhotos'
  | 'downloadChatAlbumPhoto' | 'openChatAlbum' | 'openReadableChatAlbumFolder' | 'listAttachmentStates' | 'listStoredAttachments'
  | 'listStoredAttachmentSenders' | 'listAgentStatuses' | 'listWorkRecords' | 'listFriends' | 'listConversationMembers' | 'listMessageReaders'
  | 'listSystemActivity' | 'listSystemErrors' | 'controlState' | 'isIdle';

/** Returns the read methods of the facade, in the key order of the facade object. */
export function createFacadeReads(deps: FacadeReadsDeps): Pick<DesktopServiceFacade, FacadeReadKeys> {
  const { options, messages, accounts, agents, chatResources, attachmentStorage, agentLineSend, systemSnapshot, monitorAliasedStatuses, runtimeSettings } = deps;
  const lineMedia = deps.lineMedia;
  return {
    async handleLineMedia(target, signal) {
      const serve = (source: import('../../line-media.js').LineMediaSource | null) => lineMedia().handle(source, signal);
      if (target.type === 'sticon') {
        const stored = await options.pool.query<{ raw: unknown; text_content: string | null }>(
          `SELECT text_content,${boundedSticonRawSql()} raw
           FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4`,
          [target.accountId, target.chatType, target.chatId, target.messageId]);
        const raw = stored.rows[0]?.raw;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return serve(null);
        const rawRecord = raw as Record<string, unknown>;
        const range = projectSticons(rawRecord, stored.rows[0]?.text_content ?? null)[target.index];
        if (!range) return serve(null);
        return serve(lineMedia().sticonSource(range.resource.productId, range.resource.sticonId, range.resource.animated));
      }
      if (target.type === 'reaction') {
        // Paid reaction icon: only when the stored native row really holds that reaction; same sticon source and disk cache.
        const stored = await options.pool.query<{ row: unknown }>(
          `SELECT raw #> '{native,row}' AS row FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4`,
          [target.accountId, target.chatType, target.chatId, target.messageId]);
        const present = nativeReactions({ native: { row: stored.rows[0]?.row } })
          .some((group) => group.kind === 'PAID' && group.productId === target.productId && group.emojiId === target.emojiId);
        return serve(present ? lineMedia().sticonSource(target.productId, target.emojiId, false) : null);
      }
      if (target.type === 'sticker') {
        const stored = await options.pool.query<{ kind: string; raw: unknown }>(
          'SELECT kind,raw FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=$4',
          [target.accountId, target.chatType, target.chatId, target.messageId]);
        const row = stored.rows[0];
        // A recalled sticker is displayed from its preserved pre-recall envelope (raw.recall.original).
        const rawRecord = typeof row?.raw === 'object' && row.raw !== null ? row.raw as { recall?: { original?: unknown } } : null;
        const sticker = (row?.kind === 'sticker' ? parseLineStickerDescriptor(row.raw) : null)
          ?? (rawRecord?.recall?.original ? parseLineStickerDescriptor({ native: rawRecord.recall.original }) : null);
        if (!sticker) return serve(null);
        return serve(lineMedia().stickerSource(sticker.stickerId, sticker.animated));
      }
      if (target.type === 'attachment') {
        const item = await messages.getAttachment(target.attachmentId);
        if (!item || item.accountId !== target.accountId || item.chatType !== target.chatType || item.chatId !== target.chatId
          || (item.kind !== 'image' && !(item.kind === 'video' && item.status !== 'ready'))) return serve(null);
        // A not-ready image or video gets its preview file from the preview service, or nothing when it has none. A ready video gets nothing.
        return serve(lineMedia().attachmentSource(target.attachmentId, target));
      }
      if (target.type === 'albumPhoto') return serve(lineMedia().albumPhotoSource(target.albumId, target.photoId, target));
      if (target.type === 'profilePicture') return serve(lineMedia().avatarSource(target.picturePath));
      let result: { rows: Array<{ picture_path: string | null }> };
      if (target.type === 'account') {
        result = await options.pool.query('SELECT picture_path FROM line_accounts WHERE account_id=$1 AND own_mid IS NOT NULL', [target.accountId]);
      } else if (target.type === 'conversation') {
        result = await options.pool.query(`SELECT ${CONVERSATION_PICTURE_SQL} picture_path FROM conversations c JOIN line_accounts la ON la.account_id=c.account_id ${PEER_CONTACT_JOIN} WHERE c.account_id=$1 AND c.chat_type=$2 AND c.chat_id=$3`,
          [target.accountId, target.chatType, target.chatId]);
      } else {
        result = await options.pool.query(`SELECT ${senderPictureSql({ m: 'm', la: 'la', c: 'c', cm: 'cm', senderContact: 'sender_contact', peerContact: 'peer_contact' })} picture_path
          FROM (SELECT $2::text chat_type,$4::text sender_id) m JOIN line_accounts la ON la.account_id=$1
          JOIN conversations c ON c.account_id=$1 AND c.chat_type=$2 AND c.chat_id=$3
          LEFT JOIN conversation_members cm ON cm.account_id=$1 AND cm.chat_type=$2 AND cm.chat_id=$3 AND cm.member_id=$4
          LEFT JOIN line_contacts sender_contact ON sender_contact.account_id=$1 AND sender_contact.mid=$4
          LEFT JOIN line_contacts peer_contact ON peer_contact.account_id=$1 AND c.chat_type='direct' AND peer_contact.mid=c.chat_id`,
          [target.accountId, target.chatType, target.chatId, target.memberId]);
      }
      const picturePath = result.rows[0]?.picture_path;
      return serve(picturePath ? lineMedia().avatarSource(picturePath) : null);
    },
    async listMessages(key, cursor, limit, exactMessageId) {
      const page = exactMessageId
        ? { messages: [await messages.getMessage(key, exactMessageId)].filter((item): item is NonNullable<typeof item> => item !== null), nextCursor: null }
        : await messages.listMessages(key, cursor, limit);
      // External-monitor accounts mirror LINE's own unread count; opening a chat here must not clear it.
      if (cursor === null && !exactMessageId && (await accounts.resolveCapabilities(key.accountId))?.connectionMode !== 'EXTERNAL_MONITOR') {
        await messages.markConversationRead(key);
      }
      const sticonRows = page.messages.length ? await options.pool.query<{ message_id: string; raw: unknown; text_content: string | null }>(
        `SELECT message_id,text_content,${boundedSticonRawSql()} raw
         FROM messages WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3 AND message_id=ANY($4::text[]) LIMIT 100`,
          [key.accountId, key.chatType, key.chatId, page.messages.slice(0, 100).map((item) => item.messageId)]) : { rows: [] };
      const sticonsById = new Map(sticonRows.rows.map((row) => {
        const raw = row.raw && typeof row.raw === 'object' && !Array.isArray(row.raw) ? row.raw as Record<string, unknown> : {};
        return [row.message_id, projectSticons(raw, row.text_content)] as const;
      }));
      const details = page.messages.length ? await options.pool.query<{
        message_id: string; reply_to_message_id: string | null; sender_id: string; own_mid: string | null; is_own: boolean;
        resolved_sender_name: string | null;
        reply_message_id: string | null; reply_sender_id: string | null; reply_own_mid: string | null; reply_is_own: boolean;
        reply_sender_name: string | null; reply_sender_picture_path: string | null; reply_conversation_picture_path: string | null;
        reply_account_picture_path: string | null;
        reply_text: string | null; reply_kind: string | null;
        sender_picture_path: string | null; account_picture_path: string | null;
        attachments: Array<{ id: string; kind: 'image' | 'video' | 'audio' | 'file'; name: string; mimeType: string | null; sizeBytes: number | null; status: string; canRetryManually: boolean; blockReason?: string | null; previewKind?: string | null; externalSource?: boolean }>;
      }>(`SELECT m.message_id,m.reply_to_message_id,m.sender_id,la.own_mid,
          ${ownMessageSql('m', 'la')} AS is_own,
          ${SENDER_NAME_SQL} resolved_sender_name,
          rd.message_id reply_message_id,rd.sender_id reply_sender_id,rd.own_mid reply_own_mid,rd.is_own reply_is_own,
          rd.sender_name reply_sender_name,rd.sender_picture_path reply_sender_picture_path,
          rd.conversation_picture_path reply_conversation_picture_path,
          rd.account_picture_path reply_account_picture_path,rd.text_content reply_text,rd.kind reply_kind,
          ${SENDER_PICTURE_SQL} sender_picture_path,la.picture_path account_picture_path,
          COALESCE(jsonb_agg(jsonb_build_object('id',a.attachment_id,'kind',a.kind,'name',COALESCE(NULLIF(BTRIM(a.name), ''), ''),
            'mimeType',COALESCE(a.mime_type,'application/octet-stream'),'sizeBytes',COALESCE(a.size_bytes,0),
            'status',CASE WHEN a.status <> 'ready' AND m.occurred_at < now() - interval '7 days'
                AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                  AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR') THEN 'expired'
              WHEN a.status='failed' AND a.retry_count < $5 AND a.retry_after IS DISTINCT FROM 'infinity'::timestamptz
                AND NOT EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                  AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR') THEN 'queued' ELSE a.status END,
            'blockReason',CASE WHEN a.status='queued' AND a.error = ANY($6::text[]) THEN a.error END,
            'externalSource',EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'),
            'previewKind',CASE WHEN a.status <> 'ready' AND a.kind IN ('image','video') THEN (SELECT s.source_kind FROM external_attachment_sources s
                WHERE s.attachment_id = a.attachment_id AND s.source_status = 'thumb_ready' AND s.thumbnail_relative_path IS NOT NULL
                  AND s.source_kind IN ('original_preview','thumbnail')) END,
            'canRetryManually',(la.status='connected' AND (m.occurred_at >= now() - interval '7 days' OR NOT EXISTS (SELECT 1 FROM message_source_provenance p
                WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'))
              AND (a.status='expired' OR (a.status='failed' AND (a.retry_count >= $5 OR a.retry_after='infinity'::timestamptz
                OR EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                  AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR')))
                OR (a.status='queued' AND EXISTS (SELECT 1 FROM message_source_provenance p WHERE p.account_id=a.account_id
                  AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'))))
              OR (a.status IN ('queued','failed') AND a.kind IN ('image','video','file') AND a.chat_type IN ('direct','group','room')
             AND m.occurred_at >= now() - interval '7 days' AND EXISTS (SELECT 1 FROM message_source_provenance p
               WHERE p.account_id=a.account_id AND p.message_id=a.message_id AND p.origin='EXTERNAL_MONITOR'))))
            FILTER (WHERE a.attachment_id IS NOT NULL),'[]'::jsonb) attachments
        FROM messages m JOIN line_accounts la ON la.account_id=m.account_id
        JOIN conversations c ON c.account_id=m.account_id AND c.chat_type=m.chat_type AND c.chat_id=m.chat_id
        LEFT JOIN conversation_members cm ON cm.account_id=m.account_id AND cm.chat_type=m.chat_type
          AND cm.chat_id=m.chat_id AND cm.member_id=m.sender_id
        ${SENDER_CONTACT_JOIN}
        ${PEER_CONTACT_JOIN}
        LEFT JOIN LATERAL (
          SELECT qm.message_id,qm.sender_id,qla.own_mid,${ownMessageSql('qm', 'qla')} AS is_own,${REPLY_SENDER_NAME_SQL} sender_name,
            ${REPLY_SENDER_PICTURE_SQL} sender_picture_path,${conversationPictureSql({ c: 'qc', la: 'qla', peerContact: 'quoted_peer_contact' })} conversation_picture_path,
            qla.picture_path account_picture_path,qm.text_content,qm.kind
          FROM messages qm
          JOIN line_accounts qla ON qla.account_id=qm.account_id
          JOIN conversations qc ON qc.account_id=qm.account_id AND qc.chat_type=qm.chat_type AND qc.chat_id=qm.chat_id
          LEFT JOIN conversation_members qcm ON qcm.account_id=qm.account_id AND qcm.chat_type=qm.chat_type
            AND qcm.chat_id=qm.chat_id AND qcm.member_id=qm.sender_id
          LEFT JOIN line_contacts quoted_sender_contact ON quoted_sender_contact.account_id=qm.account_id AND quoted_sender_contact.mid=qm.sender_id
          LEFT JOIN line_contacts quoted_peer_contact ON quoted_peer_contact.account_id=qc.account_id
            AND qc.chat_type='direct' AND quoted_peer_contact.mid=qc.chat_id
          WHERE qm.account_id=m.account_id AND qm.chat_type=m.chat_type AND qm.chat_id=m.chat_id
            AND qm.message_id=m.reply_to_message_id
          LIMIT 1
        ) rd ON true
        LEFT JOIN attachments a ON a.account_id=m.account_id AND a.chat_type=m.chat_type AND a.chat_id=m.chat_id AND a.message_id=m.message_id
        WHERE m.account_id=$1 AND m.chat_type=$2 AND m.chat_id=$3 AND m.message_id=ANY($4::text[])
        GROUP BY m.message_id,m.reply_to_message_id,m.sender_id,m.chat_type,cm.picture_path,la.picture_path,c.picture_path,
          sender_contact.picture_path,peer_contact.picture_path,
          rd.message_id,rd.sender_id,rd.own_mid,rd.sender_name,rd.sender_picture_path,rd.conversation_picture_path,rd.account_picture_path,rd.text_content,rd.kind,
          ${ownMessageSql('m', 'la')},rd.is_own,
          ${NAME_RESOLUTION_GROUP_COLUMNS}`,
      [key.accountId, key.chatType, key.chatId, page.messages.map((item) => item.messageId), runtimeSettings.get('conversationSettings').attachmentAutoAttemptLimit, [...ATTACHMENT_BLOCK_REASONS]]) : { rows: [] };
      const byId = new Map(details.rows.map((row) => [row.message_id, row]));
      const agentStatuses = new Map<string, { jobId: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'; revision: string }>();
      if (page.messages.length) {
        try {
          const jobs = await options.pool.query<{ job_id: string; source_message_id: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'; revision: string }>(
            `SELECT DISTINCT ON (source_message_id) job_id, source_message_id, status, ((extract(epoch FROM updated_at) * 1000000)::numeric(20,0))::text AS revision FROM agent_jobs WHERE account_id=$1 AND chat_type=$2 AND chat_id=$3
             AND source_type='line' AND source_message_id=ANY($4::text[]) ORDER BY source_message_id,(retry_of_job_id IS NOT NULL) DESC,updated_at DESC`,
            [key.accountId, key.chatType, key.chatId, page.messages.map((item) => item.messageId)]);
          for (const job of jobs.rows) agentStatuses.set(job.source_message_id, { jobId: job.job_id, status: job.status, revision: job.revision });
          for (const job of await monitorAliasedStatuses(key,page.messages.map((item)=>item.messageId))) {
            agentStatuses.set(job.messageId,{jobId:job.jobId,status:job.status,revision:job.revision});
          }
        } catch { /* Agent projection is optional; message detail must remain available. */ }
      }
      const timeline: TimelineMessage[] = page.messages.map((item) => { const detail = byId.get(item.messageId);
        const outbound = detail?.is_own === true;
        // Display-only original recovered from the stored pre-recall envelope; never written back to `content`.
        const recalledBridge = item.recallOriginal ? bridgeNativeEnvelope(item.recallOriginal) : null;
        const recalledText = item.recallOriginal ? nativeMessageText(item.recallOriginal) : null;
        const recalledSticker = item.recallOriginal && recalledBridge?.kind === 'sticker' ? parseLineStickerDescriptor({ native: item.recallOriginal }) : null;
        const { sourceDeleted: _sourceDeleted, recallOriginal: _recallOriginal, reactions: itemReactions, ...visible } = item;
        return ({ ...visible, text: item.text?.trim() || !recalledText ? item.text : recalledText, sticonRanges: (sticonsById.get(item.messageId) ?? []).map(({ start, end, resource }) => ({ ...resource, start, end })), senderName: detail?.resolved_sender_name ?? item.senderId,
        kind: item.kind, sticker: item.sticker ?? recalledSticker,
        agentJobStatus: agentStatuses.get(item.messageId)?.status ?? null,
        agentJobId: agentStatuses.get(item.messageId)?.jobId ?? null,
        agentJobRevision: agentStatuses.get(item.messageId)?.revision ?? null,
        senderAvatarAvailable: outbound ? Boolean(detail?.account_picture_path) : Boolean(detail?.sender_picture_path),
        replyTo: detail?.reply_message_id ? (() => {
          const replyOutbound = detail.reply_is_own === true;
          const textPreview = detail.reply_text?.trim();
          const previewCharacters = textPreview ? Array.from(textPreview) : [];
          return { messageId: detail.reply_message_id, senderId: detail.reply_sender_id!,
            senderName: detail.reply_sender_name ?? detail.reply_sender_id!, direction: replyOutbound ? 'outbound' as const : 'inbound' as const,
            senderAvatarAvailable: replyOutbound ? Boolean(detail.reply_account_picture_path)
              : key.chatType === 'direct' ? Boolean(detail.reply_conversation_picture_path) : Boolean(detail.reply_sender_picture_path),
            preview: textPreview ? (previewCharacters.length > 80 ? `${previewCharacters.slice(0, 79).join('')}…` : textPreview) : kindPreview(detail.reply_kind) ?? '訊息內容',
            ...(!textPreview ? { display: { kind: (['sticker', 'image', 'video', 'audio', 'file', 'contact', 'location'].includes(detail.reply_kind ?? '') ? detail.reply_kind : 'message') as import('@line-agent/contracts').GeneratedPreview['kind'] } } : {}) };
        })() : null,
        direction: outbound ? 'outbound' : 'inbound', replyToMessageId: detail?.reply_to_message_id ?? null,
        deleted: item.content?.type === 'unsent' || item.sourceDeleted, deletedAtSource: item.sourceDeleted,
        ...(outbound && (item.readCount ?? 0) > 0 ? { readCount: Math.min(item.readCount!, MESSAGE_READER_LIMIT) } : {}),
        ...(itemReactions && itemReactions.length > 0 ? { reactions: itemReactions.slice(0, 20).map((group) => ({ kind: group.kind,
          ...(group.productId ? { productId: group.productId } : {}), ...(group.emojiId ? { emojiId: group.emojiId } : {}),
          count: Math.min(group.count, 10000), reactorNames: group.reactorNames.slice(0, 50).map((name) => name.slice(0, 100)),
          ...(group.own ? { own: true } : {}) })) } : {}),
        recalledContent: recalledBridge?.content?.type === 'unsent' ? null : recalledBridge?.content ?? null,
        recalledKind: recalledBridge?.kind ?? null, recalledText,
        edited: item.edited ? { editedAt: item.edited.editedAt, versions: item.edited.versions.slice(0, 20).map((version) => ({ text: version.text.slice(0, 4000), until: version.until })) } : null,
        attachments: (detail?.attachments ?? []).map((attachment) => ({ id: attachment.id, kind: attachment.kind, name: attachment.name,
          mimeType: attachment.mimeType ?? 'application/octet-stream', sizeBytes: Number(attachment.sizeBytes ?? 0), status: attachment.status,
          canRetryManually: attachment.canRetryManually,
          ...(attachment.externalSource === true ? { externalSource: true } : {}),
          ...(attachment.previewKind === 'original_preview' || attachment.previewKind === 'thumbnail' ? { previewKind: attachment.previewKind } : {}),
          ...(isAttachmentBlockReason(attachment.blockReason) ? { blockReason: attachment.blockReason } : {}) })) }); });
      return { messages: timeline, olderCursor: page.nextCursor };
    },
    async listChatNotes(key, cursor) { return chatResources.listNotes(key, cursor); },
    async getChatNote(key, postId) { return chatResources.getNote(key, postId); },
    async listChatAlbums(key, cursor, refresh) { return chatResources.listAlbums(key, cursor, undefined, 'modal', undefined, refresh); },
    async listChatAlbumPhotos(key, albumId, cursor, refresh) { return chatResources.listAlbumPhotos(key, albumId, cursor, undefined, refresh); },
    async downloadChatAlbumPhoto(key, albumId, photoId, oid, prefix) { return chatResources.downloadAlbumPhoto(key, albumId, photoId, oid, prefix); },
    async openChatAlbum(key, albumId, signal) { return chatResources.openAlbum(key, albumId, signal); },
    async openReadableChatAlbumFolder(key, albumId, signal) { return chatResources.openReadableAlbumFolder(key, albumId, signal); },
    async listAttachmentStates(key, attachmentIds) {
      return messages.listAttachmentStates(key, attachmentIds, runtimeSettings.get('conversationSettings').attachmentAutoAttemptLimit);
    },
    async listStoredAttachments(key, cursor, limit, senderId) {
      return attachmentStorage.listStoredAttachments(key, cursor, limit, senderId ?? null);
    },
    async listStoredAttachmentSenders(key) {
      return { senders: await attachmentStorage.listStoredAttachmentSenders(key) };
    },
    async listAgentStatuses(key, messageIds) {
      if (!isWritableChatType(key.chatType)) return [];
      const rows = await agents.listLineJobStatus({ ...key, chatType: key.chatType }, messageIds);
      const statuses=rows.filter((row): row is typeof row & { sourceMessageId: string } => row.sourceMessageId !== null)
        .map((row) => ({ messageId: row.sourceMessageId, jobId: row.jobId, status: row.status, revision: row.revision }));
      return [...statuses,...await monitorAliasedStatuses(key,messageIds)];
    },
    async listWorkRecords() {
      const result = await options.pool.query<{ work_record_id: string; title: string; status: WorkRecord['status']; account_id: string; chat_type: WorkRecord['key']['chatType']; chat_id: string; updated_at: Date }>(
        "SELECT work_record_id,title,'todo'::text AS status,account_id,chat_type,chat_id,updated_at FROM work_records WHERE account_id IS NOT NULL ORDER BY updated_at DESC LIMIT 100");
      return result.rows.map((row) => ({ id: row.work_record_id, title: row.title, status: row.status,
        key: { accountId: row.account_id, chatType: row.chat_type, chatId: row.chat_id }, messageIds: [], attachmentIds: [], updatedAt: row.updated_at.toISOString() }));
    },
    async listFriends(accountId) {
      // LINE ContactStatus 1 = FRIEND. Name rule matches the chat list: nickname, then profile name (then the stored chat title).
      const result = await options.pool.query<{ mid: string; name: string; avatar_available: boolean; has_conversation: boolean }>(
        `SELECT lc.mid, COALESCE(NULLIF(lc.nickname, ''), NULLIF(lc.display_name, ''), NULLIF(c.title, ''), '') AS name,
           (COALESCE(lc.picture_path, '') <> '') AS avatar_available, (c.chat_id IS NOT NULL) AS has_conversation
         FROM line_contacts lc
         LEFT JOIN conversations c ON c.account_id = lc.account_id AND c.chat_type = 'direct' AND c.chat_id = lc.mid
         WHERE lc.account_id = $1 AND lc.native_status = 1
         ORDER BY name, lc.mid LIMIT ${FRIEND_LIST_LIMIT}`, [accountId]);
      return result.rows.map((row) => ({ mid: row.mid, name: row.name, avatarAvailable: row.avatar_available, hasConversation: row.has_conversation }));
    },
    async listConversationMembers(key) {
      return { members: await messages.listConversationMembers(key) };
    },
    async listMessageReaders(key, messageId) {
      return { readers: await messages.listMessageReaders(key, messageId, { limit: MESSAGE_READER_LIMIT }) };
    },
    async listSystemActivity() {
      const state = await systemSnapshot();
      return systemActivityResult(state.audit, state.attachments);
    },
    async listSystemErrors() {
      const state = await systemSnapshot();
      return systemErrorsResult({ ...state.audit, events: state.audit.value }, state.terminalAttachments);
    },
    async controlState() {
      const state = await accounts.getControlState();
      const pending = await options.pool.query<{ count: string }>("SELECT count(*) FROM agent_deliveries WHERE status IN ('pending','sending')");
      return { activeAccountId: state.activeAccountId, epoch: state.controlEpoch, pendingOutbound: Number(pending.rows[0]?.count ?? 0) };
    },
    async isIdle() {
      const busy = await options.pool.query<{ jobs: boolean; deliveries: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM agent_jobs WHERE status IN ('queued','running')) AS jobs, EXISTS (SELECT 1 FROM agent_deliveries WHERE status IN ('pending','sending')) AS deliveries");
      const row = busy.rows[0];
      // A missing row is not proof of idle: report the unknown state as busy without a reason.
      if (!row) return { idle: false, reason: null };
      if (row.jobs) return { idle: false, reason: 'agent_jobs' };
      if (row.deliveries) return { idle: false, reason: 'deliveries' };
      if (agentLineSend.hasPending()) return { idle: false, reason: 'line_send' };
      return { idle: true, reason: null };
    },
  };
}
