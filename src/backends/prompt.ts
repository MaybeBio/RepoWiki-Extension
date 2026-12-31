import type { HistoryTurn } from './types';

const HISTORY_HEADER = '[Conversation history]';
const HISTORY_SEPARATOR = '\n\n';
const QUESTION_HEADER = '[Question]';
const TRUNCATION_MARKER = '\n…[truncated]';

/**
 * Format recent Q/A turns for backends without server-side threads.
 *
 * Walk newest to oldest, keeping each turn in full while it fits the
 * remaining `maxChars` budget (including the header, separators and any
 * truncation marker). When a turn overflows, truncate that turn's answer to
 * the remaining budget, then stop and reverse the collected turns into
 * chronological order. Returns `""` when there is nothing that fits.
 */
export function formatHistory(history: HistoryTurn[], maxTurns = 4, maxChars = 8000): string {
  if (history.length === 0 || maxTurns <= 0 || maxChars <= 0) return '';
  const recent = history.slice(-maxTurns);
  if (recent.length === 0) return '';

  let remaining = maxChars - HISTORY_HEADER.length - HISTORY_SEPARATOR.length;
  const blocks: string[] = [];

  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i];
    const labelParts: string[] = [];
    if (turn.repo) {
      const repos = [turn.repo, ...(turn.extraRepos ?? [])].join(', ');
      labelParts.push(repos);
    }
    if (turn.backend) labelParts.push(turn.mode ? `${turn.backend}/${turn.mode}` : turn.backend);
    const label = labelParts.length > 0 ? `[${labelParts.join(' · ')}] ` : '';
    const prefix = `${label}Q: ${turn.question}\n\nA: `;
    const separator = blocks.length > 0 ? HISTORY_SEPARATOR.length : 0;
    const overhead = separator + prefix.length;
    if (overhead > remaining) break;

    const original = turn.answer;
    if (overhead + original.length <= remaining) {
      blocks.unshift(prefix + original);
      remaining -= overhead + original.length;
      continue;
    }

    const answerBudget = remaining - overhead;
    if (answerBudget >= TRUNCATION_MARKER.length) {
      const truncated =
        original.slice(0, answerBudget - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
      blocks.unshift(prefix + truncated);
    }
    break;
  }

  if (blocks.length === 0) return '';
  return `${HISTORY_HEADER}${HISTORY_SEPARATOR}${blocks.join(HISTORY_SEPARATOR)}`;
}

/**
 * Combine project context and local history ahead of the user's question.
 * Returns the question untouched when there is no context or history.
 */
export function buildPrompt(
  question: string,
  context: string,
  history: HistoryTurn[] = [],
  opts?: { maxTurns?: number; maxChars?: number },
): string {
  const sections: string[] = [];
  const trimmedContext = context.trim();
  if (trimmedContext) sections.push(trimmedContext);
  const historyBlock = formatHistory(history, opts?.maxTurns, opts?.maxChars).trim();
  if (historyBlock) sections.push(historyBlock);
  if (sections.length === 0) return question;
  return `${sections.join('\n\n')}\n\n${QUESTION_HEADER}\n${question}`;
}
