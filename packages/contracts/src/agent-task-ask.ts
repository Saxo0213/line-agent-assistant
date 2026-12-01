// Portions ported from Orca (https://github.com/stablyai/orca), commit 3d92f957, MIT License, Copyright (c) 2026 Lovecast Inc.
import { z } from 'zod';
import { AGENT_TASK_LIMITS } from './agent-task.js';

/** An Agent's needs_you question: its context text and up to a few decisions, each with options. */
export const AGENT_TASK_ASK_LIMITS = {
  questions: 5,
  options: 8,
  prompt: 500,
  label: 150,
  detail: 500
} as const;

const L = AGENT_TASK_ASK_LIMITS;

function distinct(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

const OptionSchema = z.object({
  label: z.string().trim().min(1, 'An option needs its label.').max(L.label),
  detail: z.string().trim().max(L.detail).optional()
});

const QuestionSchema = z
  .object({
    prompt: z.string().trim().min(1, 'A decision needs its question.').max(L.prompt),
    options: z.array(OptionSchema).max(L.options, `A decision takes up to ${L.options} options.`),
    /** Index into `options`. */
    recommended: z.number().int().min(0).optional(),
    /** Pick several options. */
    multi: z.boolean().optional()
  })
  .refine((question) => question.recommended === undefined || question.recommended < question.options.length, 'The recommended option is not one of its options.')
  .refine((question) => distinct(question.options.map((option) => option.label)), 'Each option of a decision needs its own label.');

export const AgentTaskAskSchema = z.object({
  /** The Agent's own words around the decisions. */
  context: z.string().trim().max(AGENT_TASK_LIMITS.text).optional(),
  questions: z
    .array(QuestionSchema)
    .min(1)
    .max(L.questions, `An ask takes up to ${L.questions} decisions.`)
    .refine((questions) => distinct(questions.map((question) => question.prompt)), 'Each decision needs its own question.')
});

export type AgentTaskAsk = z.infer<typeof AgentTaskAskSchema>;

/** The ask a stored question event carries, or null. */
export function agentTaskAskOf(data: Record<string, unknown>): AgentTaskAsk | null {
  const parsed = AgentTaskAskSchema.safeParse(data.ask);
  return parsed.success ? parsed.data : null;
}

/** The ask as plain text: the context, then each decision and its options. */
export function agentTaskAskText(ask: AgentTaskAsk): string {
  const decisions = ask.questions.map((question, index) => {
    const head = ask.questions.length > 1 ? `${index + 1}. ${question.prompt}` : question.prompt;
    const options = question.options.map((option, at) => {
      const recommended = question.recommended === at ? ' (recommended)' : '';
      const detail = option.detail ? `: ${option.detail}` : '';
      return `   - ${option.label}${recommended}${detail}`;
    });
    return [head, ...options].join('\n');
  });
  return [ask.context?.trim(), ...decisions].filter(Boolean).join('\n\n');
}
