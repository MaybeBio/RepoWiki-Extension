import { describe, expect, it } from 'vitest';
import { normalizeRepo } from '../src/backends/repo';
import { InvalidRepoError } from '../src/backends/errors';

it.each([
  ['facebook/react', 'facebook/react'],
  ['  facebook/react  ', 'facebook/react'],
  ['github.com/facebook/react', 'facebook/react'],
  ['www.github.com/facebook/react', 'facebook/react'],
  ['https://github.com/facebook/react/tree/main', 'facebook/react'],
  ['http://github.com/facebook/react.git', 'facebook/react'],
])('normalizes %s', (raw, expected) => {
  expect(normalizeRepo(raw)).toBe(expected);
});

it.each(['', '   ', 'facebook', 'https://github.com/facebook', 'foo bar/baz'])('rejects %s', (raw) => {
  expect(() => normalizeRepo(raw)).toThrow(InvalidRepoError);
});
