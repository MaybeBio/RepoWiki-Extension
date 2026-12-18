// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { enhanceCodeBlocks, renderMarkdown } from '../src/webview/markdown';

describe('renderMarkdown', () => {
  it('sanitizes scripts and event handlers', () => {
    const html = renderMarkdown('hi <script>alert(1)</script><img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
  });

  it('turns references into links only in text nodes', () => {
    const html = renderMarkdown('See [1] and `[2]`', 2);
    expect(html).toContain('<a href="#" data-ref="1">[1]</a>');
    expect(html).toContain('<code>[2]</code>');
    expect(renderMarkdown('See [5]', 2)).not.toContain('data-ref="5"');
  });

  it('keeps fenced code blocks intact', () => {
    const html = renderMarkdown('```js\nconst x = [1];\n```', 1);
    expect(html).toContain('const x = [1];');
    expect(html).not.toContain('data-ref');
  });

  it('does not linkify references inside existing links', () => {
    const html = renderMarkdown('[see [1]](https://example.com)', 1);
    expect(html).not.toContain('data-ref');
  });

  it('leaves references untouched when referenceCount is omitted or zero', () => {
    expect(renderMarkdown('See [1]')).not.toContain('data-ref');
    expect(renderMarkdown('See [1]', 0)).not.toContain('data-ref');
  });

  it('handles multiple references and out-of-range numbers in one paragraph', () => {
    const html = renderMarkdown('A [1] B [2] C [3]', 2);
    expect(html).toContain('<a href="#" data-ref="1">[1]</a>');
    expect(html).toContain('<a href="#" data-ref="2">[2]</a>');
    expect(html).not.toContain('data-ref="3"');
    expect(html).toContain('[3]');
  });

  it('renders standard markdown structures', () => {
    const html = renderMarkdown('# Title\n\n- item [1]', 1);
    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<li>item <a href="#" data-ref="1">[1]</a></li>');
  });
});

describe('enhanceCodeBlocks', () => {
  it('wraps fenced code blocks with a header and copy button', () => {
    const container = document.createElement('div');
    container.innerHTML = '<pre><code class="language-js">const x = 1;</code></pre>';
    enhanceCodeBlocks(container);

    const block = container.querySelector('.code-block');
    expect(block).not.toBeNull();
    expect(block?.querySelector('.code-lang')?.textContent).toBe('js');
    expect(block?.querySelector('button.copy-btn')?.textContent).toBe('Copy');
    expect(block?.querySelector('pre code')?.textContent).toBe('const x = 1;');
  });

  it('leaves non-code content untouched', () => {
    const container = document.createElement('div');
    container.innerHTML = '<p>hello</p>';
    enhanceCodeBlocks(container);
    expect(container.querySelector('.code-block')).toBeNull();
    expect(container.textContent).toBe('hello');
  });

  it('moves link targets to data-href while keeping reference anchors', () => {
    const html = renderMarkdown('See [docs](https://example.com/a) and [1]', 1);
    expect(html).toContain('data-href="https://example.com/a"');
    expect(html).not.toContain(' href="https://example.com/a"');
    expect(html).toContain('<a href="#" data-ref="1">[1]</a>');
  });
});
