import { z } from 'zod';

/**
 * Flattened, human-readable Zod failure.
 *
 * Plan §4: on a failed LLM draft, "return the flattened Zod error to the model
 * and retry". The same formatting is what makes a bad hand-written storyboard
 * or style profile debuggable, so it lives here rather than in the LLM adapter.
 */
export function formatZodError(error: z.ZodError): string {
  return zodIssueLines(error).map(line => `  ${line}`).join('\n');
}

/**
 * One line per issue, unindented.
 *
 * The LLM orchestrator (Phase 4) feeds these back to the planner as correction
 * context one bullet at a time, so it needs the lines rather than the assembled
 * block. Same formatting, one implementation.
 */
export function zodIssueLines(error: z.ZodError): string[] {
  return error.issues.map(issue => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    return `${path}: ${issue.message}`;
  });
}

/** Parse or throw with the flattened error in the message. */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, context: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`${context} failed validation:\n${formatZodError(result.error)}`);
  }
  return result.data;
}
