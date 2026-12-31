export type MermaidRenderer = (id: string, source: string) => Promise<string>;

let renderSequence = 0;
const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const ZOOM_STEP = 1.25;

interface SvgSize {
  width: number;
  height: number;
}

function parseViewBox(svg: Element): SvgSize | undefined {
  const viewBox = svg.getAttribute('viewBox');
  if (!viewBox) return undefined;
  const nums = viewBox
    .trim()
    .split(/[\s,]+/)
    .map((part) => Number(part));
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) return undefined;
  if (nums[2] <= 0 || nums[3] <= 0) return undefined;
  return { width: nums[2], height: nums[3] };
}

/** Use the diagram's intrinsic size so wide graphs aren't squeezed into the panel. */
function normalizeSvgSize(svg: Element): SvgSize | undefined {
  const size = parseViewBox(svg);
  if (!size) return undefined;
  const el = svg as unknown as {
    style?: CSSStyleDeclaration;
    setAttribute(name: string, value: string): void;
  };
  if (el.style) el.style.maxWidth = 'none';
  el.setAttribute('width', String(size.width));
  el.setAttribute('height', String(size.height));
  return size;
}

function prefersDarkTheme(): boolean {
  const cls = document.body?.classList;
  if (!cls) return false;
  return cls.contains('vscode-dark') || cls.contains('vscode-high-contrast');
}

async function defaultRenderer(id: string, source: string): Promise<string> {
  const mod = await import('mermaid');
  const mermaid = mod.default;
  const noMax = { useMaxWidth: false };
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: prefersDarkTheme() ? 'dark' : 'default',
    themeVariables: { fontFamily: 'var(--vscode-font-family)' },
    flowchart: noMax,
    sequence: noMax,
    class: noMax,
    state: noMax,
    er: noMax,
    gantt: noMax,
    journey: noMax,
    gitGraph: { useMaxWidth: false },
    pie: noMax,
    mindmap: noMax,
    timeline: noMax,
  });
  const { svg } = await mermaid.render(id, source);
  return svg;
}

interface ViewerState {
  scale: number;
  panMode: boolean;
  dragging: boolean;
  lastX: number;
  lastY: number;
}

function attachViewerControls(
  wrapper: HTMLElement,
  diagram: HTMLElement,
  svg: Element,
): void {
  const baseSize = normalizeSvgSize(svg);
  const state: ViewerState = { scale: 1, panMode: false, dragging: false, lastX: 0, lastY: 0 };

  const toolbar = document.createElement('div');
  toolbar.className = 'mermaid-toolbar';

  const makeButton = (label: string, title: string, extraClass = ''): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `mermaid-tool-btn ${extraClass}`.trim();
    btn.textContent = label;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    return btn;
  };

  const panBtn = makeButton('Pan', 'Pan mode: drag to move the diagram', 'mermaid-pan-btn');
  const zoomOut = makeButton('−', 'Zoom out');
  const zoomLabel = document.createElement('span');
  zoomLabel.className = 'mermaid-zoom-label';
  zoomLabel.textContent = '100%';
  const zoomIn = makeButton('+', 'Zoom in');
  const resetBtn = makeButton('Reset', 'Reset zoom and position');
  toolbar.append(panBtn, zoomOut, zoomLabel, zoomIn, resetBtn);

  const applyScale = (): void => {
    zoomLabel.textContent = `${Math.round(state.scale * 100)}%`;
    if (baseSize && typeof svg.setAttribute === 'function') {
      svg.setAttribute('width', String(Math.round(baseSize.width * state.scale)));
      svg.setAttribute('height', String(Math.round(baseSize.height * state.scale)));
    } else {
      const styled = svg as unknown as { style?: CSSStyleDeclaration };
      if (styled.style) styled.style.transform = `scale(${state.scale})`;
    }
    if (state.scale >= MAX_SCALE) zoomIn.disabled = true;
    else zoomIn.disabled = false;
    if (state.scale <= MIN_SCALE) zoomOut.disabled = true;
    else zoomOut.disabled = false;
  };

  const setPanMode = (enabled: boolean): void => {
    state.panMode = enabled;
    panBtn.classList.toggle('active', enabled);
    panBtn.setAttribute('aria-pressed', String(enabled));
    diagram.classList.toggle('mermaid-pannable', enabled);
  };

  const reset = (): void => {
    state.scale = 1;
    diagram.scrollLeft = 0;
    diagram.scrollTop = 0;
    applyScale();
  };

  panBtn.addEventListener('click', () => setPanMode(!state.panMode));
  zoomIn.addEventListener('click', () => {
    state.scale = Math.min(MAX_SCALE, state.scale * ZOOM_STEP);
    applyScale();
  });
  zoomOut.addEventListener('click', () => {
    state.scale = Math.max(MIN_SCALE, state.scale / ZOOM_STEP);
    applyScale();
  });
  resetBtn.addEventListener('click', reset);

  diagram.addEventListener('pointerdown', (ev) => {
    if (!state.panMode) return;
    state.dragging = true;
    state.lastX = ev.clientX;
    state.lastY = ev.clientY;
    diagram.classList.add('mermaid-dragging');
    try {
      diagram.setPointerCapture(ev.pointerId);
    } catch {
      // ignore synthetic events without pointer capture support
    }
    ev.preventDefault();
  });
  diagram.addEventListener('pointermove', (ev) => {
    if (!state.panMode || !state.dragging) return;
    const dx = ev.clientX - state.lastX;
    const dy = ev.clientY - state.lastY;
    state.lastX = ev.clientX;
    state.lastY = ev.clientY;
    diagram.scrollLeft -= dx;
    diagram.scrollTop -= dy;
  });
  const endDrag = (ev: PointerEvent): void => {
    if (!state.dragging) return;
    state.dragging = false;
    diagram.classList.remove('mermaid-dragging');
    try {
      diagram.releasePointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
  };
  diagram.addEventListener('pointerup', endDrag);
  diagram.addEventListener('pointercancel', endDrag);

  const header = wrapper.querySelector('.code-header');
  if (header) header.after(toolbar);
  else wrapper.insertBefore(toolbar, diagram);
  applyScale();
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
      const header = wrapper.querySelector('.code-header');
      if (header) header.after(diagram);
      const svgEl = diagram.querySelector('svg');
      if (svgEl) attachViewerControls(wrapper, diagram, svgEl);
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
