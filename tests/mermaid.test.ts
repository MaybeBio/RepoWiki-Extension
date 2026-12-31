// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMermaidBlocks } from '../src/webview/mermaid';

function setup(lang = 'mermaid', source = 'graph TD; A-->B') {
  const container = document.createElement('div');
  const wrapper = document.createElement('div');
  wrapper.className = 'code-block';
  const header = document.createElement('div');
  header.className = 'code-header';
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.className = `language-${lang}`;
  code.textContent = source;
  pre.appendChild(code);
  wrapper.append(header, pre);
  container.appendChild(wrapper);
  return { container, wrapper, header, pre, code };
}

describe('renderMermaidBlocks', () => {
  it('renders mermaid code blocks into a diagram and keeps source collapsed', async () => {
    const { container, wrapper } = setup();
    const calls: string[] = [];
    await renderMermaidBlocks(container, async (id, source) => {
      calls.push(source);
      return `<svg id="${id}"><title>diagram</title></svg>`;
    });
    expect(calls).toEqual(['graph TD; A-->B']);
    const diagram = wrapper.querySelector('.mermaid-diagram');
    expect(diagram?.innerHTML).toContain('<svg');
    expect(diagram?.querySelector('svg')?.id).toMatch(/^mermaid-diagram-/);
    const details = wrapper.querySelector('details.mermaid-source');
    expect(details).not.toBeNull();
    expect(details?.querySelector('pre code.language-mermaid')?.textContent).toBe('graph TD; A-->B');
    expect(wrapper.dataset.mermaidState).toBe('done');
  });

  it('keeps the source visible and shows an error when rendering fails', async () => {
    const { container, wrapper, pre } = setup();
    await renderMermaidBlocks(container, async () => {
      throw new Error('syntax error');
    });
    expect(wrapper.querySelector('.mermaid-source')).toBeNull();
    expect(wrapper.contains(pre)).toBe(true);
    const err = wrapper.querySelector('.mermaid-error');
    expect(err?.textContent).toContain('syntax error');
    expect(wrapper.dataset.mermaidState).toBe('error');
  });

  it('ignores non-mermaid code blocks', async () => {
    const { container, wrapper } = setup('typescript', 'const x = 1');
    await renderMermaidBlocks(container, async () => '<svg/>');
    expect(wrapper.querySelector('.mermaid-diagram')).toBeNull();
    expect(wrapper.dataset.mermaidState).toBeUndefined();
  });
});
