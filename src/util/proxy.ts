import { HttpsProxyAgent } from 'https-proxy-agent';
import { ProxyAgent } from 'undici';
import WebSocket from 'ws';
import type { WebSocketLike } from '../backends/deepwiki';

export interface ProxyConfig {
  /** Resolved proxy URL (with scheme), or undefined when no proxy is configured. */
  url?: string;
  /** Hosts/domains that bypass the proxy (NO_PROXY style). */
  noProxy: string[];
}

const ENV_PROXY_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
];

/** Trim and normalize a proxy value; "off"/"direct"/"none" disables it. */
export function normalizeProxyUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  const lower = value.toLowerCase();
  if (lower === 'off' || lower === 'direct' || lower === 'none') return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return `http://${value}`;
}

/** Resolve a proxy URL from an explicit setting, falling back to env vars. */
export function resolveProxyUrl(
  configured?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = normalizeProxyUrl(configured);
  if (explicit) return explicit;
  for (const key of ENV_PROXY_KEYS) {
    const value = normalizeProxyUrl(env[key]);
    if (value) return value;
  }
  return undefined;
}

export function parseNoProxy(raw?: string | string[]): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return list.map((item) => item.trim().toLowerCase()).filter((item) => item.length > 0);
}

/** Resolve the no-proxy list from a setting, falling back to NO_PROXY env vars. */
export function resolveNoProxy(
  configured?: string | string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const fromSetting = parseNoProxy(configured);
  if (fromSetting.length > 0) return fromSetting;
  return parseNoProxy(env.NO_PROXY ?? env.no_proxy ?? '');
}

function hostnameOf(target: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try {
      return new URL(target).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  return target.replace(/^\[|\]$/g, '').toLowerCase();
}

/** True when ``host`` matches a NO_PROXY entry (suffix or exact match). */
export function shouldBypassProxy(target: string, noProxy: string[]): boolean {
  const host = hostnameOf(target);
  if (!host) return false;
  for (const entry of noProxy) {
    if (entry === '*') return true;
    const pattern = entry.replace(/^\*\./, '').replace(/^\./, '');
    if (!pattern) continue;
    const bare = pattern.split(':')[0];
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

/** Proxy URL to use for ``target``, or undefined when bypassed/unconfigured. */
export function proxyForTarget(config: ProxyConfig, target: string): string | undefined {
  if (!config.url) return undefined;
  if (shouldBypassProxy(target, config.noProxy)) return undefined;
  return config.url;
}

const agents = new Map<string, ProxyAgent>();

function agentFor(proxyUrl: string): ProxyAgent {
  let agent = agents.get(proxyUrl);
  if (!agent) {
    agent = new ProxyAgent(proxyUrl);
    agents.set(proxyUrl, agent);
  }
  return agent;
}

type FetchWithDispatcher = RequestInit & { dispatcher?: ProxyAgent };

/** Build a fetch that routes requests through the configured proxy. */
export function createProxiedFetch(getConfig: () => ProxyConfig): typeof fetch {
  return (input, init) => {
    const target =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const proxyUrl = proxyForTarget(getConfig(), target);
    if (!proxyUrl) return fetch(input, init);
    const proxied: FetchWithDispatcher = { ...(init ?? {}), dispatcher: agentFor(proxyUrl) };
    return fetch(input, proxied as RequestInit);
  };
}

/** Build a `ws` constructor that tunnels WebSocket connections via the proxy. */
export function createProxiedWebSocketCtor(
  getConfig: () => ProxyConfig,
): new (url: string) => WebSocketLike {
  return class ProxiedWebSocket implements WebSocketLike {
    private readonly inner: WebSocket;

    constructor(url: string) {
      const proxyUrl = proxyForTarget(getConfig(), url);
      if (proxyUrl) {
        this.inner = new WebSocket(url, { agent: new HttpsProxyAgent(proxyUrl) });
      } else {
        this.inner = new WebSocket(url);
      }
    }

    on(event: 'message', cb: (data: unknown) => void): void;
    on(event: 'close' | 'error', cb: (...args: unknown[]) => void): void;
    on(event: string, cb: (...args: unknown[]) => void): void {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      this.inner.on(event as any, cb as (...args: any[]) => void);
    }

    close(): void {
      this.inner.close();
    }
  };
}
