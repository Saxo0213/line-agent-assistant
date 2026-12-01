import { z } from 'zod';

/** Dedicated Main/renderer channel for the start-at-login setting; it carries no LINE data and needs no database. */
export const AUTO_START_CHANNEL = 'line-agent:auto-start';

export const AutoStartStateSchema = z.strictObject({ enabled: z.boolean() });
export type AutoStartState = z.infer<typeof AutoStartStateSchema>;

export const AutoStartRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('getState') }),
  z.strictObject({ type: z.literal('setEnabled'), enabled: z.boolean() }),
]);
export type AutoStartRequest = z.infer<typeof AutoStartRequestSchema>;
