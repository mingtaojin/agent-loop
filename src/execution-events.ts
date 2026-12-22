import { z } from 'zod';

export const executionEventSchema = z.object({
  threadId: z.string(), turnId: z.string().nullable(), itemId: z.string().nullable(),
  kind: z.enum(['agent_start', 'agent_delta', 'agent_message', 'tool_start', 'tool_output', 'tool_end', 'turn_start', 'turn_end', 'turn_status', 'error']),
  label: z.string(), text: z.string(), createdAt: z.number(), isFinalAnswer: z.boolean().optional(),
});
export type ExecutionEvent = z.infer<typeof executionEventSchema>;
export type VisibleExecution = Omit<ExecutionEvent, 'createdAt'> & { key: string; seq: number; taskId: string; createdAt: number | null };
export type ExecutionHistory = Omit<VisibleExecution, 'taskId' | 'seq'>[];
export const executionTextLimit = 32_768;
export const summaryExecutionEventKinds = ['agent_message', 'error'] as const;
export function isSummaryExecutionEvent(event: Pick<ExecutionEvent, 'kind' | 'text'>): boolean {
  return (event.kind === 'agent_message' || event.kind === 'error') && event.text.trim().length > 0;
}
export function boundedExecutionText(text: string): string {
  if (text.length <= executionTextLimit) return text;
  let end = executionTextLimit;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\n…`;
}
export function executionKey(event: Pick<ExecutionEvent, 'threadId' | 'turnId' | 'itemId' | 'kind'>): string {
  const category = event.kind.startsWith('agent_') ? 'agent' : event.kind.startsWith('tool_') ? 'tool' : event.kind.startsWith('turn_') ? 'turn' : event.kind;
  return JSON.stringify([event.threadId, event.turnId, event.itemId, category]);
}
