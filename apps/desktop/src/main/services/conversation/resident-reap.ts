import type { DistillTarget } from '@line-agent/database';
import { parseResidentKey, type ResidentIdentity, type ResidentProvider } from '../agent-resident.js';

/** The part of the reap event of a resident process that the handler reads. */
export interface ReapedResident {
  key: string;
  turnsCompleted: number;
  capturedSessionId: string | undefined;
  /** The time (epoch ms) of the checkpoint request of the Agent on this process, when it made one. */
  checkpointRequested?: number | undefined;
}

export interface ResidentReapDeps {
  /** The Auto-Slim reason of the reaped process (its Turn count or transcript size is over the limit), or undefined. */
  slimReason(reaped: ReapedResident): string | undefined;
  /** Forgets the stored provider session id of the chat at this generation (of the provider of the resident). True when it was cleared. */
  clearExternalSession(identity: ResidentIdentity, generation: number, capturedSessionId: string, provider: ResidentProvider): Promise<boolean>;
  /** The checkpoint ran: the cooldown of the next checkpoint of the chat starts. */
  checkpointExecuted(identity: ResidentIdentity, nowMs: number): void;
  /** Distills the Turns that were not distilled yet. */
  distill(target: DistillTarget): Promise<unknown>;
  /** One audit line (a bounded code, no text and no MID). */
  audit(detail: string): void;
  now(): number;
}

/** The distill target of a reaped resident: a direct chat, or the Agent room. A group chat has no Turns and no memory principal: null. */
export function distillTargetOfResident(identity: ResidentIdentity, generation: number, provider: ResidentProvider = 'claude'): DistillTarget | null {
  if (identity[0] === 'ui') return { kind: 'room', provider, generation };
  if (identity[1] !== 'direct') return null;
  return { kind: 'chat', chatId: identity[2], provider, generation };
}

/**
 * The work at the idle reap of a resident process, and at the capacity reap (CliTalkAgent stream_json_host.rs reap_idle_sessions); a failover, a
 * self-heal, a reset and an exit are not reaps and never come here:
 * 1. Auto-Slim and the checkpoint of the Agent forget the stored provider session id (once, when either applies).
 * 2. The checkpoint starts its cooldown.
 * 3. The Turns that were not distilled yet are distilled.
 */
export async function handleResidentReaped(reaped: ReapedResident, deps: ResidentReapDeps): Promise<void> {
  const parsed = parseResidentKey(reaped.key);
  if (parsed === null) return;
  const slim = deps.slimReason(reaped);
  const checkpointRequested = reaped.checkpointRequested !== undefined;
  if ((slim !== undefined || checkpointRequested) && reaped.capturedSessionId !== undefined) {
    const cleared = await deps.clearExternalSession(parsed.identity, parsed.generation, reaped.capturedSessionId, parsed.provider);
    if (slim !== undefined) deps.audit(`auto_slim:${slim}:${cleared ? 'cleared' : 'kept'}`);
    if (checkpointRequested) deps.audit(`checkpoint:${cleared ? 'cleared' : 'kept'}`);
  }
  if (checkpointRequested) deps.checkpointExecuted(parsed.identity, deps.now());
  const target = distillTargetOfResident(parsed.identity, parsed.generation, parsed.provider);
  if (target) await deps.distill(target);
}
