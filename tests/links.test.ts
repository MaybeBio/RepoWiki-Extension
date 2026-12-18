import { describe, expect, it } from 'vitest';
import { resolveLink } from '../src/webview/links';

const github = (path: string) => `https://github.com/facebook/react/blob/HEAD/${path}`;

describe('resolveLink', () => {
  it('keeps absolute http(s) links', () => {
    expect(resolveLink('https://example.com/a')).toBe('https://example.com/a');
  });

  it('ignores anchors and mailto', () => {
    expect(resolveLink('#section', { repo: 'facebook/react', backend: 'codewiki' })).toBeNull();
    expect(resolveLink('mailto:a@b.c', { repo: 'facebook/react', backend: 'zread' })).toBeNull();
  });

  it('maps CodeWiki encoded paths to GitHub blobs', () => {
    const href = '%2Ffacebook%2Freact%2Fpackages%2Freact-reconciler%2Fsrc%2FReactFiber.js%23L134';
    expect(resolveLink(href, { repo: 'facebook/react', backend: 'codewiki' })).toBe(
      github('packages/react-reconciler/src/ReactFiber.js#L134'),
    );
  });

  it('maps Zread source paths to GitHub blobs', () => {
    expect(
      resolveLink('packages/react-reconciler/src/ReactFiber.js#L88-L89', {
        repo: 'facebook/react',
        backend: 'zread',
      }),
    ).toBe(github('packages/react-reconciler/src/ReactFiber.js#L88-L89'));
  });

  it('maps Zread wiki slugs to zread pages', () => {
    expect(
      resolveLink('11-fiber-architecture-overview', {
        repo: 'facebook/react',
        backend: 'zread',
      }),
    ).toBe('https://zread.ai/facebook/react/11-fiber-architecture-overview');
  });

  it('maps DeepWiki wiki slugs to deepwiki pages', () => {
    expect(
      resolveLink('11-fiber-architecture-overview', {
        repo: 'facebook/react',
        backend: 'deepwiki',
      }),
    ).toBe('https://deepwiki.com/facebook/react/11-fiber-architecture-overview');
  });

  it('uses the wiki commit sha when present', () => {
    expect(
      resolveLink('packages/f.js#L10', {
        repo: 'facebook/react',
        backend: 'zread',
        commit: 'abc1234',
      }),
    ).toBe('https://github.com/facebook/react/blob/abc1234/packages/f.js#L10');
    expect(
      resolveLink('%2Ffacebook%2Freact%2Fpackages%2Ff.js%23L10', {
        repo: 'facebook/react',
        backend: 'codewiki',
        commit: 'abc1234',
      }),
    ).toBe('https://github.com/facebook/react/blob/abc1234/packages/f.js#L10');
  });
});
