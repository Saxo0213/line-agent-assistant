import { CHECKPOINT_COOLDOWN_SECONDS, CHECKPOINT_MIN_TURNS } from '@line-agent/contracts';
import { parseResidentKey, type ResidentIdentity } from '../agent-resident.js';

/** The result of checkpoint_session: the flag is set, or a guard refused it with its real code. */
export type CheckpointResult = { ok: true } | { ok: false; code: 'no_resident' | 'too_few_turns' | 'cooldown'; message: string };

export interface CheckpointDeps {
  /** The live resident processes (the key the bridge uses, the Turn count, and the job that the process runs now). */
  residentInfos(predicate: (key: string) => boolean): Array<{ key: string; turnsCompleted: number; currentJobId: string | undefined }>;
  /** Sets the flag on the live process. False when it is not live any more. */
  arm(key: string, nowMs: number): boolean;
  now(): number;
}

const identityText = (identity: ResidentIdentity): string => JSON.stringify(identity);

/**
 * Port of CliTalkAgent mcp_checkpoint_session. The Agent calls the tool when a task segment is done and nothing is pending. The tool only sets a
 * flag on the live resident process (in memory); the next idle reap distills and clears the resume id.
 *
 * The caller is the resident process that runs the job now (the runtime binding: ResidentInfo.currentJobId), not the chat fields of the job row:
 * a room job that runs on the resident of the shared admin chat finds that resident. Guards, in this order: a live resident process that runs the
 * job, at least CHECKPOINT_MIN_TURNS Turns in this process, and CHECKPOINT_COOLDOWN_SECONDS since the last executed checkpoint of the chat
 * (the identity of the resident).
 */
export function createCheckpointService(deps: CheckpointDeps) {
  /** When the last checkpoint of each resident identity ran (at its reap), in epoch ms. In memory, like the flag. */
  const lastExecuted = new Map<string, number>();

  return {
    async request(jobId: string): Promise<CheckpointResult> {
      const live = deps.residentInfos(() => true).find((info) => info.currentJobId === jobId);
      const parsed = live ? parseResidentKey(live.key) : null;
      if (!live || parsed === null) {
        return { ok: false, code: 'no_resident', message: 'checkpoint_session 護欄【session 未活著】：目前沒有活著的常駐程序在執行這個 job（可能已被閒置回收，或這個 job 不是常駐程序的 job），無法掛上檢查點旗標。' };
      }
      if (live.turnsCompleted < CHECKPOINT_MIN_TURNS) {
        return { ok: false, code: 'too_few_turns',
          message: `checkpoint_session 護欄【回合數不足】：本 session 目前只累積 ${live.turnsCompleted} 回合，未達門檻 ${CHECKPOINT_MIN_TURNS}（太早翻頁的成本划不來省下的脈絡疊加）。` };
      }
      const now = deps.now();
      const last = lastExecuted.get(identityText(parsed.identity));
      if (last !== undefined) {
        const elapsed = Math.floor(Math.max(0, now - last) / 1000);
        if (elapsed < CHECKPOINT_COOLDOWN_SECONDS) {
          return { ok: false, code: 'cooldown',
            message: `checkpoint_session 護欄【冷卻中】：距離上次翻頁只過了 ${elapsed} 秒，未滿 ${CHECKPOINT_COOLDOWN_SECONDS} 秒；還要等約 ${CHECKPOINT_COOLDOWN_SECONDS - elapsed} 秒才能再次宣告。` };
        }
      }
      if (!deps.arm(live.key, now)) {
        return { ok: false, code: 'no_resident', message: 'checkpoint_session 護欄【entry 消失】：確認存活之後、掛旗標之前常駐程序被回收，請重試。' };
      }
      return { ok: true };
    },

    /** The reap executed the checkpoint of the chat: the cooldown starts now (CliTalkAgent record_checkpoint_executed). */
    executed(identity: ResidentIdentity, nowMs: number): void { lastExecuted.set(identityText(identity), nowMs); },
  };
}
