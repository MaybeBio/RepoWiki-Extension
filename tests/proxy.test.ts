import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProxiedFetch,
  normalizeProxyUrl,
  parseNoProxy,
  proxyForTarget,
  resolveNoProxy,
  resolveProxyUrl,
  shouldBypassProxy,
  type ProxyConfig,
} from '../src/util/proxy';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('normalizeProxyUrl', () => {
  it('trims, adds http:// and treats off/direct/none as unset', () => {
    expect(normalizeProxyUrl(' 127.0.0.1:7890 ')).toBe('http://127.0.0.1:7890');
    expect(normalizeProxyUrl('http://proxy.local:8080')).toBe('http://proxy.local:8080');
    expect(normalizeProxyUrl('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
    expect(normalizeProxyUrl('off')).toBeUndefined();
    expect(normalizeProxyUrl('direct')).toBeUndefined();
    expect(normalizeProxyUrl('')).toBeUndefined();
    expect(normalizeProxyUrl(undefined)).toBeUndefined();
  });
});

describe('resolveProxyUrl', () => {
  it('prefers the explicit setting over env vars', () => {
    const env = { HTTPS_PROXY: 'http://env-proxy:8080' } as NodeJS.ProcessEnv;
    expect(resolveProxyUrl('http://setting:7890', env)).toBe('http://setting:7890');
    expect(resolveProxyUrl('', env)).toBe('http://env-proxy:8080');
    expect(resolveProxyUrl(undefined, env)).toBe('http://env-proxy:8080');
  });

  it('reads lower-case and ALL_PROXY env vars', () => {
    expect(resolveProxyUrl('', { https_proxy: 'http://p:1' } as NodeJS.ProcessEnv)).toBe(
      'http://p:1',
    );
    expect(resolveProxyUrl('', { ALL_PROXY: 'http://p:2' } as NodeJS.ProcessEnv)).toBe(
      'http://p:2',
    );
    expect(resolveProxyUrl('off', {} as NodeJS.ProcessEnv)).toBeUndefined();
  });
});

describe('noProxy matching', () => {
  it('parses comma-separated entries and falls back to env', () => {
    expect(parseNoProxy(' localhost, .internal ,, ')).toEqual(['localhost', '.internal']);
    expect(resolveNoProxy('', { NO_PROXY: 'a.com,b.com' } as NodeJS.ProcessEnv)).toEqual([
      'a.com',
      'b.com',
    ]);
    expect(resolveNoProxy('c.com', { NO_PROXY: 'a.com' } as NodeJS.ProcessEnv)).toEqual([
      'c.com',
    ]);
  });

  it('matches exact hosts, subdomains and wildcards', () => {
    expect(shouldBypassProxy('https://api.devin.ai/ada', ['api.devin.ai'])).toBe(true);
    expect(shouldBypassProxy('https://sub.example.com/x', ['.example.com'])).toBe(true);
    expect(shouldBypassProxy('https://example.com/x', ['example.com'])).toBe(true);
    expect(shouldBypassProxy('https://notexample.com/x', ['example.com'])).toBe(false);
    expect(shouldBypassProxy('https://anything.test/', ['*'])).toBe(true);
    expect(shouldBypassProxy('https://api.devin.ai/ada', ['codewiki.google'])).toBe(false);
  });

  it('proxyForTarget returns undefined when bypassed or unconfigured', () => {
    const config: ProxyConfig = { url: 'http://p:7890', noProxy: ['localhost'] };
    expect(proxyForTarget(config, 'https://codewiki.google/')).toBe('http://p:7890');
    expect(proxyForTarget(config, 'http://localhost:3000/')).toBeUndefined();
    expect(proxyForTarget({ noProxy: [] }, 'https://codewiki.google/')).toBeUndefined();
  });
});

describe('createProxiedFetch', () => {
  it('attaches a dispatcher only for proxied hosts', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response('ok');
    });

    const config: ProxyConfig = { url: 'http://127.0.0.1:7890', noProxy: ['localhost'] };
    const proxied = createProxiedFetch(() => config);

    await proxied('https://codewiki.google/');
    await proxied('http://localhost:3000/');
    expect(Boolean(calls[0].init && 'dispatcher' in calls[0].init)).toBe(true);
    expect(calls[1].init).toBeUndefined();

    const direct = createProxiedFetch(() => ({ noProxy: [] }));
    await direct('https://api.devin.ai/ada/eta');
    expect(calls[2].init).toBeUndefined();
  });
});
