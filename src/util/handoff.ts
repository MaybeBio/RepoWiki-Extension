import type { AssistantMessage, Conversation, UserMessage } from '../state/types';

export const HANDOFF_MAX_TURNS = 4;
export const HANDOFF_MAX_CHARS = 8000;
export const HANDOFF_MAX_ANSWER_CHARS = 16000;

export interface HandoffLimits {
  maxTurns?: number;
  maxChars?: number;
  maxAnswerChars?: number;
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n…[truncated: showing ${maxChars} of ${text.length} chars]`,
    truncated: true,
  };
}

function formatReferences(answer: AssistantMessage): string {
  const lines = answer.references.map((ref, index) => {
    let location = ref.file_path;
    if (ref.range_start !== null) {
      location +=
        ref.range_end !== null && ref.range_end !== ref.range_start
          ? `:${ref.range_start}-${ref.range_end}`
          : `:${ref.range_start}`;
    }
    return `${index + 1}. ${location}`;
  });
  return lines.length > 0 ? lines.join('\n') : '(none)';
}

/** Build the prompt used by the "Continue in Copilot" action. */
export function buildCopilotHandoff(
  conversation: Conversation,
  answer: AssistantMessage,
  limits: HandoffLimits = {},
): string {
  const maxTurns = Math.max(0, limits.maxTurns ?? HANDOFF_MAX_TURNS);
  const maxChars = Math.max(0, limits.maxChars ?? HANDOFF_MAX_CHARS);
  const maxAnswerChars = Math.max(0, limits.maxAnswerChars ?? HANDOFF_MAX_ANSWER_CHARS);

  const target = answer.target;
  const repos = target
    ? [target.repo, ...(target.extraRepos ?? [])].join(', ')
    : undefined;
  const repo = repos ?? conversation.repo;
  const backend = target?.backend ?? conversation.backend;
  const mode = target?.mode ?? conversation.mode;
  const messages = conversation.messages;
  const answerIndex = messages.findIndex((m) => m.id === answer.id);
  const end = answerIndex >= 0 ? answerIndex : messages.length;

  let questionIndex = -1;
  for (let i = end - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      questionIndex = i;
      break;
    }
  }
  const question =
    questionIndex >= 0 ? (messages[questionIndex] as UserMessage).text : '';

  // Gather recent user/assistant pairs before the current turn, newest first.
  const pairs: string[] = [];
  let used = 0;
  let turns = 0;
  let omittedEarlier = false;
  for (let i = questionIndex - 1; i >= 0 && turns < maxTurns; ) {
    const assistant = messages[i].role === 'assistant' ? (messages[i] as AssistantMessage) : undefined;
    if (!assistant) {
      i -= 1;
      continue;
    }
    const assistantIndex = i;
    if (assistantIndex - 1 < 0 || messages[assistantIndex - 1].role !== 'user') {
      i -= 1;
      continue;
    }
    const user = messages[assistantIndex - 1] as UserMessage;
    const turnTarget = assistant.target ?? user.target;
    const label = turnTarget
      ? ` (${[turnTarget.repo, ...(turnTarget.extraRepos ?? [])].join(', ')} · ${turnTarget.backend}${turnTarget.backend === 'deepwiki' ? `/${turnTarget.mode}` : ''})`
      : '';
    const block = `### User${label}\n${user.text}\n\n### RepoWiki\n${assistant.body}`;
    if (used + block.length > maxChars) {
      omittedEarlier = true;
      break;
    }
    pairs.unshift(block);
    used += block.length;
    turns += 1;
    i = assistantIndex - 2;
  }
  for (let i = questionIndex - 1; i >= 0 && turns >= maxTurns; i -= 1) {
    if (messages[i].role === 'assistant') {
      omittedEarlier = true;
      break;
    }
  }

  const answerText = truncate(answer.body ?? '', maxAnswerChars);

  const sections: string[] = [];
  sections.push(
    [
      'Continue from this RepoWiki Chat answer as a coding agent in the current workspace.',
      `Repository: ${repo ?? '(not set)'}`,
      `Backend: ${backend} (${mode})`,
    ].join('\n'),
  );
  if (pairs.length > 0 || omittedEarlier) {
    const previous = [
      '## Previous conversation (recent turns)',
      ...(omittedEarlier ? ['_Earlier turns omitted._', ''] : []),
      ...pairs,
    ];
    sections.push(previous.join('\n\n'));
  }
  sections.push(`## Question\n${question}`);
  sections.push(`## RepoWiki answer\n${answerText.text}`);
  sections.push(`## Referenced source locations\n${formatReferences(answer)}`);
  sections.push(
    '## Your task\n' +
      'Use this answer as context. Inspect the relevant files in the repository, ' +
      'apply the necessary code changes, and run the appropriate tests or commands.',
  );
  return sections.join('\n\n');
}
