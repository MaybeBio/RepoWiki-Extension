import { describe, expect, it } from 'vitest';
import { buildCopilotHandoff, HANDOFF_MAX_ANSWER_CHARS } from '../src/util/handoff';
import type { AssistantMessage, Conversation, UserMessage } from '../src/state/types';

function user(id: string, text: string): UserMessage {
  return { id, role: 'user', text, createdAt: 0 };
}
function assistant(id: string, body: string, refs: AssistantMessage['references'] = []): AssistantMessage {
  return {
    id,
    role: 'assistant',
    body,
    references: refs,
    status: 'done',
    createdAt: 0,
  };
}
function conversation(messages: Conversation['messages']): Conversation {
  return {
    id: 'c1',
    title: 't',
    repo: 'facebook/react',
    backend: 'deepwiki',
    mode: 'fast',
    thread: {},
    messages,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe('buildCopilotHandoff', () => {
  it('includes repo, backend, question, answer, references and task', () => {
    const ans = assistant('a1', 'Use ReactFiberWorkLoop.js.', [
      { file_path: 'packages/react/index.js', range_start: 22, range_end: 27 },
      { file_path: 'README.md', range_start: null, range_end: null },
    ]);
    const conv = conversation([user('u1', 'Where is the entry point?'), ans]);
    const prompt = buildCopilotHandoff(conv, ans);

    expect(prompt).toContain('Repository: facebook/react');
    expect(prompt).toContain('Backend: deepwiki (fast)');
    expect(prompt).toContain('## Question\nWhere is the entry point?');
    expect(prompt).toContain('Use ReactFiberWorkLoop.js.');
    expect(prompt).toContain('1. packages/react/index.js:22-27');
    expect(prompt).toContain('2. README.md');
    expect(prompt).toContain('Inspect the relevant files');
  });

  it('limits previous turns by maxTurns and maxChars', () => {
    const messages: Conversation['messages'] = [];
    for (let i = 1; i <= 6; i += 1) {
      messages.push(user(`u${i}`, `question ${i}`));
      messages.push(assistant(`a${i}`, `answer ${i}`));
    }
    const ans = messages[messages.length - 1] as AssistantMessage;
    const conv = conversation(messages);

    const prompt = buildCopilotHandoff(conv, ans, { maxTurns: 2, maxChars: 8000 });
    expect(prompt).toContain('question 5');
    expect(prompt).toContain('answer 5');
    expect(prompt).not.toContain('question 3');
    expect(prompt).toContain('Earlier turns omitted');

    const small = buildCopilotHandoff(conv, ans, { maxTurns: 4, maxChars: 30 });
    expect(small).not.toContain('answer 5');
    expect(small).toContain('Earlier turns omitted');
  });

  it('truncates a very long current answer with a note', () => {
    const ans = assistant('a1', 'x'.repeat(HANDOFF_MAX_ANSWER_CHARS + 100));
    const prompt = buildCopilotHandoff(conversation([user('u1', 'q'), ans]), ans);
    expect(prompt).toContain(`showing ${HANDOFF_MAX_ANSWER_CHARS} of ${HANDOFF_MAX_ANSWER_CHARS + 100} chars`);
  });
});
