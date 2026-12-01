import { AutoStartRequestSchema, type AutoStartState } from '../auto-start-protocol.js';
import type { AutoStartService } from './services/auto-start-service.js';

type Sender = { senderId: number; url: string };
export function createAutoStartIpcAdapter(options: { webContentsId: number; rendererUrl: string; service: Pick<AutoStartService, 'get' | 'set'> }) {
  return async (sender: Sender, payload: unknown): Promise<AutoStartState> => {
    if (sender.senderId !== options.webContentsId || sender.url !== options.rendererUrl) throw new Error('Renderer identity mismatch');
    const request = AutoStartRequestSchema.parse(payload);
    if (request.type === 'setEnabled') return { enabled: await options.service.set(request.enabled) };
    return { enabled: await options.service.get() };
  };
}
