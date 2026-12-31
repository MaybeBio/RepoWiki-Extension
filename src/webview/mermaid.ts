export type MermaidRenderer = (id: string, source: string) => Promise<string>;

let renderSequence = 0;

function prefersDarkTheme(): boolean {
  const cls = document.body?.classList;
  if (!cls) return false;
  return cls.contains('vscode-dark') || cls.contains('vscode-high-contrast');
}

async function defaultRenderer(id: string, source: string): Promise<string> {
  const mod = await import('mermaid');
  const mermaid = mod.default;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: prefersDarkTheme() ? 'dark' : 'default',
    themeVariables: { fontFamily: 'var(--vscode-font-family)' },
  });
  const { svg } = await mermaid.render(id, source);
  return svg;
}

/**
 * Render fenced ```mermaid code blocks (already wrapped by enhanceCodeBlocks)
 * into SVG diagrams. On failure the original source code block stays visible
 * and an error note is shown instead of breaking the whole answer.
 */
export async function renderMermaidBlocks(
  container: HTMLElement,
  renderer: MermaidRenderer = defaultRenderer,
): Promise<void> {
  const codes = Array.from(container.querySelectorAll<HTMLElement>('code.language-mermaid'));
  for (const code of codes) {
    const pre = code.closest('pre');
    const wrapper = pre?.closest<HTMLElement>('.code-block') ?? pre;
    if (!pre || !wrapper) continue;
    if (wrapper.dataset.mermaidState) continue;
    wrapper.dataset.mermaidState = 'rendering';

    const source = (code.textContent ?? '').trim();
    if (!source) {
      wrapper.dataset.mermaidState = 'done';
      continue;
    }

    const diagram = document.createElement('div');
    diagram.className = 'mermaid-diagram';
    try {
      const svg = await renderer(`mermaid-diagram-${++renderSequence}`, source);
      diagram.innerHTML = svg;
      wrapper.classList.add('mermaid-block');

      // Keep the original source accessible (and copyable) in a collapsed block.
      const details = document.createElement('details');
      details.className = 'mermaid-source';
      const summary = document.createElement('summary');
      summary.textContent = 'Mermaid source';
      details.appendChild(summary);
      pre.before(diagram);
      if (pre.parentElement !== details) {
        pre.before(details);
        details.appendChild(pre);
      }
      // Put the source block below the diagram, after the header.
      const header = wrapper.querySelector('.code-header');
      if (header) header.after(diagram);
      wrapper.dataset.mermaidState = 'done';
    } catch (err) {
      diagram.classList.add('mermaid-error');
      diagram.textContent =
        'Mermaid diagram could not be rendered' +
        (err instanceof Error && err.message ? `: ${err.message}` : '');
      pre.after(diagram);
      wrapper.dataset.mermaidState = 'error';
    }
  }
}
