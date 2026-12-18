import { describe, expect, it } from 'vitest';
import { buildHtml } from '../src/webview/html';

describe('buildHtml', () => {
  it('includes nonce-bound script and strict CSP', () => {
    const html = buildHtml({ cspSource: 'vscode-resource:', nonce: 'n1', scriptUri: 'media/main.js', styleUri: 'media/style.css' });
    expect(html).toContain("default-src 'none'; style-src vscode-resource: 'unsafe-inline'; script-src 'nonce-n1'; img-src vscode-resource: data:;");
    expect(html).toContain('<script nonce="n1" src="media/main.js"></script>');
    expect(html).toContain('<link rel="stylesheet" href="media/style.css">');
    expect(html).toContain('<div id="app"></div>');
    expect(html).not.toMatch(/<script(?![^>]*src=)/);
  });
});
