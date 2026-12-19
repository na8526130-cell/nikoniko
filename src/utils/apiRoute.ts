import { AppSettings } from '../types';
import { getSettings } from './storage';

const envRenderUrls =
  typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_RENDER_URLS
    ? String((import.meta as any).env.VITE_RENDER_URLS)
        .split(',')
        .map((s: string) => s.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    : [];

const envWorkerUrls =
  typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_WORKER_URLS
    ? String((import.meta as any).env.VITE_WORKER_URLS)
        .split(',')
        .map((s: string) => s.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    : [];

const envVercelUrl =
  typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_VERCEL_URL
    ? String((import.meta as any).env.VITE_VERCEL_URL).trim().replace(/\/+$/, '')
    : '';

export const RENDER_SERVER_URLS: string[] =
  envRenderUrls.length > 0
    ? envRenderUrls
    : [
        'https://nikoniko-4.onrender.com',
        'https://nikoniko-dass.onrender.com',
        'https://nikoniko-ju6x.onrender.com',
        'https://nikoniko-twn2.onrender.com'
      ];

export const WORKER_SERVER_URLS: string[] =
  envWorkerUrls.length > 0
    ? envWorkerUrls
    : ['https://niconico.i21018775.workers.dev', 'https://niconico.ha3838522.workers.dev'];

export const RENDER_SERVER_URL = RENDER_SERVER_URLS[0];
export const CF_WORKER_URL = WORKER_SERVER_URLS[0];

export const QUOTA_EXCEEDED_MESSAGE =
  '本日のサーバー上限に達しました（日本時間 朝9:00 にリセットされます）';
export const LIVE_CAPACITY_FULL_MESSAGE =
  '現在生放送の視聴枠が満員です（通常動画は利用できます）';
export const QUOTA_EXCEEDED_EVENT = 'zero:quota-exceeded';

const AUTO_NODE_KEY = 'zeroAutoNodeBase';
const VIEWER_ID_KEY = 'zeroLiveViewerId';
const NODE_COOLDOWN_MS = 60_000;
const unhealthyNodeUntil = new Map<string, number>();

function markNodeUnhealthy(baseUrl: string): void {
  unhealthyNodeUntil.set(baseUrl, Date.now() + NODE_COOLDOWN_MS);
}

function clearNodeUnhealthy(baseUrl: string): void {
  unhealthyNodeUntil.delete(baseUrl);
}

function isNodeHealthy(baseUrl: string): boolean {
  const until = unhealthyNodeUntil.get(baseUrl);
  if (!until) return true;
  if (Date.now() >= until) {
    unhealthyNodeUntil.delete(baseUrl);
    return true;
  }
  return false;
}

export interface AutoNodeInfo {
  baseUrl: string;
  label: string;
}

function getSessionStore(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function getConfiguredVercelUrl(): string {
  try {
    const saved = String(getSettings()?.vercelApiUrl || '').trim().replace(/\/+$/, '');
    if (saved && /^https?:\/\//i.test(saved)) return saved;
  } catch {}
  if (envVercelUrl && /^https?:\/\//i.test(envVercelUrl)) return envVercelUrl;
  return '';
}

export function getLiveViewerId(): string {
  const store = getSessionStore();
  if (!store) return `v_${Math.random().toString(36).slice(2, 10)}`;
  const existing = store.getItem(VIEWER_ID_KEY);
  if (existing) return existing;
  const created = `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    store.setItem(VIEWER_ID_KEY, created);
  } catch {}
  return created;
}

const GAS_PROXY_TIMEOUT_MS = 25000;

export function isGasRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const host = (window.location?.hostname || '').toLowerCase();
  const w = window as any;
  return Boolean(
    (w.google && w.google.script && w.google.script.run) ||
    host.endsWith('.googleusercontent.com') ||
    host === 'script.google.com'
  );
}

function getNativeFetch(): typeof fetch {
  if (typeof window !== 'undefined' && typeof (window as any).__zeroNativeFetch === 'function') {
    return (window as any).__zeroNativeFetch;
  }
  return fetch;
}

function hasGasScriptBridge(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as any;
  return Boolean(w.google && w.google.script && typeof w.google.script.run === 'object');
}

async function gasRunProxy(path: string, init?: RequestInit): Promise<Response> {
  if (!hasGasScriptBridge()) {
    throw new Error('GAS bridge unavailable');
  }
  const method = String(init?.method || 'GET').toUpperCase();
  const headersObj: Record<string, string> = {};
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headersObj[k] = v;
      });
    } else if (Array.isArray(init.headers)) {
      init.headers.forEach(([k, v]) => {
        headersObj[k] = v;
      });
    } else {
      Object.assign(headersObj, init.headers as Record<string, string>);
    }
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('GAS proxy timeout'));
    }, GAS_PROXY_TIMEOUT_MS);

    try {
      (window as any).google.script.run
        .withSuccessHandler((res: any) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          if (!res || typeof res.status !== 'number') {
            reject(new Error('Invalid GAS proxy response'));
            return;
          }
          const ct = String(res.contentType || 'application/json; charset=utf-8');
          let bodyPayload: BodyInit = String(res.body ?? '');
          if (res.isBase64 && typeof res.body === 'string') {
            try {
              const bin = atob(res.body);
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              bodyPayload = bytes;
            } catch {}
          }
          resolve(
            new Response(bodyPayload, {
              status: res.status,
              headers: { 'Content-Type': ct }
            })
          );
        })
        .withFailureHandler((err: any) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err?.message || err || 'GAS proxy error')));
        })
        .gasApiProxy(path, method, headersObj, bodyText);
    } catch (err) {
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        reject(err);
      }
    }
  });
}

export function getDistributedCandidates(): AutoNodeInfo[] {
  const isHostedOnVercel =
    typeof window !== 'undefined' && window.location.hostname.endsWith('.vercel.app');
  const inGas = isGasRuntime();
  const list: AutoNodeInfo[] = inGas
    ? []
    : [
        {
          baseUrl: '',
          label: isHostedOnVercel ? 'Vercel API (同一オリジン)' : 'メインサーバー (同一オリジン)'
        }
      ];
  WORKER_SERVER_URLS.forEach((u, i) => {
    list.push({
      baseUrl: u,
      label: `Cloudflare Worker #${i + 1}`
    });
  });
  RENDER_SERVER_URLS.forEach((u, i) => {
    list.push({
      baseUrl: u,
      label: `Render #${i + 1}`
    });
  });
  const vercelUrl = getConfiguredVercelUrl();
  if (vercelUrl && !list.some((item) => item.baseUrl === vercelUrl)) {
    list.push({
      baseUrl: vercelUrl,
      label: '外部 Vercel API'
    });
  }
  return list;
}

export function getAutoNodeDisplayInfo(): AutoNodeInfo {
  const candidates = getDistributedCandidates();
  const store = getSessionStore();
  const saved = store?.getItem(AUTO_NODE_KEY);
  if (saved !== null) {
    const matched = candidates.find((c) => c.baseUrl === saved);
    if (matched && isNodeHealthy(matched.baseUrl)) return matched;
  }
  const healthy = candidates.filter((c) => isNodeHealthy(c.baseUrl));
  const pool = healthy.length > 0 ? healthy : candidates;
  const picked = pool[Math.floor(Math.random() * pool.length)] || candidates[0];
  try {
    store?.setItem(AUTO_NODE_KEY, picked.baseUrl);
  } catch {}
  return picked;
}

export function rerollAutoNode(excludeBaseUrl?: string): AutoNodeInfo {
  const candidates = getDistributedCandidates();
  const filtered =
    excludeBaseUrl !== undefined
      ? candidates.filter((c) => c.baseUrl !== excludeBaseUrl)
      : candidates;
  const healthy = filtered.filter((c) => isNodeHealthy(c.baseUrl));
  const pool = healthy.length > 0 ? healthy : (filtered.length > 0 ? filtered : candidates);
  const picked = pool[Math.floor(Math.random() * pool.length)] || candidates[0];
  try {
    getSessionStore()?.setItem(AUTO_NODE_KEY, picked.baseUrl);
  } catch {}
  return picked;
}

export function resolveApiBaseUrl(method?: AppSettings['apiRouteMethod']): string {
  if (method === 'render') return RENDER_SERVER_URLS[0];
  if (method === 'render2') return RENDER_SERVER_URLS[1] || RENDER_SERVER_URLS[0];
  if (method === 'render3') return RENDER_SERVER_URLS[2] || RENDER_SERVER_URLS[0];
  if (method === 'render4') return RENDER_SERVER_URLS[3] || RENDER_SERVER_URLS[0];
  if (method === 'worker') return WORKER_SERVER_URLS[0];
  if (method === 'worker2') return WORKER_SERVER_URLS[1] || WORKER_SERVER_URLS[0];
  if (method === 'vercel') return getConfiguredVercelUrl() || (isGasRuntime() ? CF_WORKER_URL : '');
  if (method === 'direct') return isGasRuntime() ? CF_WORKER_URL : '';
  return getAutoNodeDisplayInfo().baseUrl;
}

export function buildApiUrl(path: string, method?: AppSettings['apiRouteMethod']): string {
  if (!path.startsWith('/')) return path;
  const base = resolveApiBaseUrl(method);
  return base ? `${base}${path}` : path;
}

export function isQuotaExceededResponse(status: number, bodyText?: string): boolean {
  if (status === 429) return true;
  if (!bodyText) return false;
  const low = bodyText.toLowerCase();
  return (
    low.includes('quota_exceeded') ||
    low.includes('error 1015') ||
    low.includes('error 1027') ||
    low.includes('daily request limit') ||
    (low.includes('workers.dev') && low.includes('limit')) ||
    low.includes('本日のサーバー上限に達しました')
  );
}

export function emitQuotaExceeded(message: string = QUOTA_EXCEEDED_MESSAGE): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(QUOTA_EXCEEDED_EVENT, { detail: { message } }));
  } catch {}
}

export async function apiFetch(
  path: string,
  init?: RequestInit,
  method: AppSettings['apiRouteMethod'] = 'auto'
): Promise<Response> {
  const nativeFetch = getNativeFetch();

  if (!path.startsWith('/')) {
    return nativeFetch(path, init);
  }

  const inGas = isGasRuntime();
  const isStatefulJobPath =
    path.startsWith('/api/dl/progress/') ||
    path.startsWith('/api/dl/file/') ||
    path.startsWith('/api/dl/cancel/');

  if (method === 'direct' && inGas && hasGasScriptBridge()) {
    try {
      const gasResp = await gasRunProxy(path, init);
      if (gasResp.status < 500 && (gasResp.status !== 404 || isStatefulJobPath)) {
        return gasResp;
      }
    } catch {}
  }

  if (method !== 'auto') {
    const base = resolveApiBaseUrl(method);
    try {
      const resp = await nativeFetch(base ? `${base}${path}` : path, init);
      if (resp.status === 429) {
        emitQuotaExceeded();
      }
      return resp;
    } catch (err) {
      if (inGas && hasGasScriptBridge()) {
        return gasRunProxy(path, init);
      }
      throw err;
    }
  }

  const candidates = getDistributedCandidates();
  const current = getAutoNodeDisplayInfo();
  const rest = candidates.filter((c) => c.baseUrl !== current.baseUrl);
  const restHealthy = rest.filter((c) => isNodeHealthy(c.baseUrl));
  const restUnhealthy = rest.filter((c) => !isNodeHealthy(c.baseUrl));
  const ordered = [
    current,
    ...restHealthy,
    ...restUnhealthy
  ];

  let lastResp: Response | null = null;
  let lastErr: unknown = null;
  let sawQuota = false;

  for (let i = 0; i < Math.min(ordered.length, 7); i++) {
    const node = ordered[i];
    const target = node.baseUrl ? `${node.baseUrl}${path}` : path;
    try {
      const resp = await nativeFetch(target, init);
      lastResp = resp;
      if (resp.status === 429) {
        sawQuota = true;
        markNodeUnhealthy(node.baseUrl);
        rerollAutoNode(node.baseUrl);
        continue;
      }
      if (resp.status === 404 && !isStatefulJobPath) {
        rerollAutoNode(node.baseUrl);
        continue;
      }
      if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
        const cloned = resp.clone();
        const txt = await cloned.text().catch(() => '');
        if (txt.includes('LIVE_CAPACITY_FULL')) {
          clearNodeUnhealthy(node.baseUrl);
          return resp;
        }
        if (isQuotaExceededResponse(resp.status, txt)) {
          sawQuota = true;
        }
        markNodeUnhealthy(node.baseUrl);
        rerollAutoNode(node.baseUrl);
        continue;
      }
      clearNodeUnhealthy(node.baseUrl);
      if (node.baseUrl !== current.baseUrl) {
        try {
          getSessionStore()?.setItem(AUTO_NODE_KEY, node.baseUrl);
        } catch {}
      }
      return resp;
    } catch (err) {
      lastErr = err;
      markNodeUnhealthy(node.baseUrl);
      rerollAutoNode(node.baseUrl);
    }
  }

  if (inGas && hasGasScriptBridge()) {
    try {
      return await gasRunProxy(path, init);
    } catch (gasErr) {
      lastErr = gasErr;
    }
  }

  if (sawQuota) {
    emitQuotaExceeded();
  }
  if (lastResp) return lastResp;
  throw lastErr || new Error('サーバーへの接続に失敗しました');
}
