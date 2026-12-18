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

  return DOMPurify.sanitize(template.innerHTML, { ADD_ATTR: ['data-ref'] });
}
