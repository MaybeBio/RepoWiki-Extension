import DOMPurify from 'dompurify';
import { marked } from 'marked';

const REF_PATTERN = /(\[\d+\])/g;

function createRefAnchor(doc: Document, n: number): HTMLAnchorElement {
  const anchor = doc.createElement('a');
  anchor.setAttribute('href', '#');
  anchor.setAttribute('data-ref', String(n));
  anchor.textContent = `[${n}]`;
  return anchor;
}

export function renderMarkdown(markdown: string, referenceCount?: number): string {
  const rawHtml = marked.parse(markdown, { async: false });

  const template = document.createElement('template');
  template.innerHTML = rawHtml;

  if (referenceCount && referenceCount > 0) {
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let node = walker.nextNode();
    while (node) {
      const parent = node.parentElement;
      const skip = parent !== null && parent.closest('pre, code, a') !== null;
      REF_PATTERN.lastIndex = 0;
      if (!skip && node.nodeValue !== null && REF_PATTERN.test(node.nodeValue)) {
        textNodes.push(node as Text);
      }
      node = walker.nextNode();
    }

    for (const textNode of textNodes) {
      const value = textNode.nodeValue ?? '';
      const parts = value.split(REF_PATTERN);
      if (parts.length <= 1) continue;
      const frag = document.createDocumentFragment();
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (i % 2 === 1) {
          const n = Number(part.slice(1, -1));
          if (n >= 1 && n <= referenceCount) {
            frag.appendChild(createRefAnchor(document, n));
          } else {
            frag.appendChild(document.createTextNode(part));
          }
        } else if (part.length > 0) {
          frag.appendChild(document.createTextNode(part));
        }
      }
      textNode.parentNode?.replaceChild(frag, textNode);
    }
  }

  const clean = DOMPurify.sanitize(template.innerHTML, { ADD_ATTR: ['data-ref'] });
  // Move ordinary link targets to data-href so the VS Code webview's own link
  // interception never swallows them; our click handler opens them explicitly
  // (in the built-in Simple Browser). Reference anchors keep their data-ref.
  const holder = document.createElement('template');
  holder.innerHTML = clean;
  holder.content.querySelectorAll('a').forEach((anchor) => {
    if (anchor.hasAttribute('data-ref')) return;
    const href = anchor.getAttribute('href');
    if (!href) return;
    anchor.removeAttribute('href');
    anchor.setAttribute('data-href', href);
    anchor.setAttribute('role', 'link');
    anchor.tabIndex = 0;
  });
  return holder.innerHTML;
}

/**
 * Wrap every fenced code block in a `.code-block` shell with a header showing
 * the language and a copy button. Runs on the live DOM after `renderMarkdown`
 * has set `innerHTML`, so the copy button is wired via event delegation in
 * `main.ts` (no inline handlers, keeping the CSP intact).
 */
export function enhanceCodeBlocks(container: HTMLElement): void {
  const blocks = container.querySelectorAll<HTMLElement>('pre');
  for (const pre of blocks) {
    const code = pre.querySelector('code');
    const langMatch = code?.className.match(/language-(\S+)/);
    const lang = langMatch ? langMatch[1] : '';

    const wrapper = document.createElement('div');
    wrapper.className = 'code-block';

    const header = document.createElement('div');
    header.className = 'code-header';
    const langLabel = document.createElement('span');
    langLabel.className = 'code-lang';
    langLabel.textContent = lang;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'copy-btn';
    copyBtn.textContent = 'Copy';
    header.append(langLabel, copyBtn);

    pre.before(wrapper);
    wrapper.append(header, pre);
  }
}
