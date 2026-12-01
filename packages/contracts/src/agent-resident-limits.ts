import { z } from 'zod';

/** Limits of the resident Claude processes that the user sets in Settings → System. */
export const AGENT_RESIDENT_MAX_COUNT_MIN = 1;
/** Each resident holds one internal MCP capability, so Main allows at most 5 residents. */
export const AGENT_RESIDENT_MAX_COUNT_MAX = 5;
export const AGENT_RESIDENT_IDLE_MINUTES_MIN = 1;
export const AGENT_RESIDENT_IDLE_MINUTES_MAX = 60;

/** `maxResidents`: most resident processes alive at one time. `idleMinutes`: idle time after which a resident process closes. */
export const AgentResidentLimitsSchema = z.strictObject({
  maxResidents: z.number().int().min(AGENT_RESIDENT_MAX_COUNT_MIN).max(AGENT_RESIDENT_MAX_COUNT_MAX),
  idleMinutes: z.number().int().min(AGENT_RESIDENT_IDLE_MINUTES_MIN).max(AGENT_RESIDENT_IDLE_MINUTES_MAX),
});
export type AgentResidentLimits = z.infer<typeof AgentResidentLimitsSchema>;

export const DEFAULT_AGENT_RESIDENT_LIMITS: AgentResidentLimits = { maxResidents: 5, idleMinutes: 10 };
