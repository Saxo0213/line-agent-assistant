import type { ConversationKey } from '@line-agent/contracts';
import type { DesktopApi } from '../preload/api.js';
import { LineMediaImage } from './LineMediaImage.js';
import { useDesktopText } from './desktop-i18n.js';

/**
 * True for an External Monitor video that the download bridge cannot get: a community or thread chat.
 * Other chat types use the file card with the bridge download.
 */
export function externalVideoOnly(attachment: { kind: string; status: string; externalSource?: boolean | undefined }, chatType: string | undefined): boolean {
  return attachment.kind === 'video' && attachment.status !== 'ready' && attachment.externalSource === true
    && (chatType === 'community' || chatType === 'thread');
}

/**
 * Video of an External Monitor community or thread chat whose original only the official LINE app can play.
 * It shows the preview (or a neutral box), the duration and the caption. It has no download control.
 */
export function ExternalVideoTile({ api, routeKey, attachment, durationMs }: {
  api: DesktopApi;
  routeKey: ConversationKey;
  attachment: { id: string; previewKind?: 'original_preview' | 'thumbnail' | undefined; status: string };
  durationMs: number | null | undefined;
}) {
  const desktopText = useDesktopText();
  return <div className="external-video-tile">
    <div className="external-video-frame">
      {attachment.previewKind && <LineMediaImage api={api} enabled attachment={{ key: routeKey, attachmentId: attachment.id }}
        revision={`${attachment.status}:${attachment.previewKind}`} fallback="" className="inline-attachment-image" alt={desktopText('video')} />}
      <span className="external-video-play" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="28" height="28" focusable="false"><path fill="currentColor" d="M8 5v14l11-7z" /></svg>
      </span>
      {durationMs != null && <span className="external-video-duration">{Math.floor(durationMs / 60000)}:{String(Math.floor(durationMs / 1000) % 60).padStart(2, '0')}</span>}
    </div>
    <div className="external-video-caption">
      <strong>{desktopText('video')}</strong>
      <small>{desktopText('externalVideoOfficialOnly')}</small>
    </div>
  </div>;
}
