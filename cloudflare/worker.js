// Cloudflare Worker: ZERO-ニコ動 最新版 (v3.0)
// 4台Render分散 (nikoniko-4 / dass / ju6x / twn2) + Vercel予備
// 生放送HLS 2秒共有キャッシュ + VOD HLS/APIエッジキャッシュ + サムネ24hエッジキャッシュ + 検索変換エッジ処理 + Cron維持

const DEFAULT_RENDER_ORIGINS = [
  'https://nikoniko-4.onrender.com',
  'https://nikoniko-dass.onrender.com',
  'https://nikoniko-ju6x.onrender.com',
  'https://nikoniko-twn2.onrender.com',
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range, X-Requested-With, X-Viewer-Id',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Edge-Cache, X-Origin-Node',
};

const QUOTA_MSG = '本日のサーバー上限に達しました（日本時間 朝9:00 にリセットされます）';
const LIVE_FULL_MSG = '現在生放送の視聴枠が満員です（通常動画は利用できます）';
const inFlightFetches = new Map();

function getUpstreamOrigins(env) {
  const raw = String(env?.RENDER_ORIGINS || env?.RENDER_ORIGIN || '').trim();
  const list = raw
    ? raw.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)
    : [...DEFAULT_RENDER_ORIGINS];

  for (const defOrigin of DEFAULT_RENDER_ORIGINS) {
    if (!raw && !list.includes(defOrigin)) list.push(defOrigin);
  }

  const vercelOrigin = String(env?.VERCEL_ORIGIN || '').trim().replace(/\/+$/, '');
  if (vercelOrigin && !list.includes(vercelOrigin)) {
    list.push(vercelOrigin);
  }
  return list.length > 0 ? list : [...DEFAULT_RENDER_ORIGINS];
}

function hashPickIndex(seed, len) {
  if (len <= 1) return 0;
  let h = 2166136261;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % len;
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function buildForwardHeaders(request) {
  const forwardHeaders = new Headers();
  for (const key of ['accept', 'accept-language', 'content-type', 'range', 'authorization', 'user-agent', 'x-viewer-id']) {
    const val = request.headers.get(key);
    if (val) forwardHeaders.set(key, val);
  }
  if (!forwardHeaders.has('user-agent')) {
    forwardHeaders.set('user-agent', 'ZERO-Nico-Worker/3.0');
  }
  return forwardHeaders;
}

function decorateCorsHeaders(upstreamHeaders, extra = {}) {
  const respHeaders = new Headers(upstreamHeaders);
  for (const [k, v] of Object.entries(CORS_HEADERS)) respHeaders.set(k, v);
  for (const [k, v] of Object.entries(extra)) respHeaders.set(k, v);
  respHeaders.delete('content-security-policy');
  respHeaders.delete('x-frame-options');
  respHeaders.delete('set-cookie');
  return respHeaders;
}

function buildCacheableHeaders(rawHeaders, extra = {}) {
  const hdrs = decorateCorsHeaders(rawHeaders, extra);
  hdrs.delete('pragma');
  hdrs.delete('expires');
  hdrs.delete('vary');
  return hdrs;
}

function isQuotaText(text) {
  const low = String(text || '').toLowerCase();
  return (
    low.includes('quota_exceeded') ||
    low.includes('error 1015') ||
    low.includes('error 1027') ||
    low.includes('daily request limit') ||
    low.includes('本日のサーバー上限に達しました')
  );
}

async function fetchWithOriginFailover(origins, buildTargetUrl, request, startIdx = 0, options = {}) {
  const method = request.method.toUpperCase();
  const canRetryBody = method === 'GET' || method === 'HEAD';
  const retryOn404 = Boolean(options.retryOn404);
  const timeoutMs = Number(options.timeoutMs || 25000);
  const forwardHeaders = buildForwardHeaders(request);

  // POST等のボディ付きリクエストでもフェイルオーバー出来るよう必要時のみバッファ
  let bufferedBody = undefined;
  if (!canRetryBody && request.body) {
    try {
      bufferedBody = await request.arrayBuffer();
    } catch {
      bufferedBody = undefined;
    }
  }

  let lastResp = null;
  let lastErr = null;
  let sawQuota = false;
  let sawLiveFull = false;
  const maxAttempts = canRetryBody || bufferedBody !== undefined || !request.body ? origins.length : 1;

  for (let i = 0; i < maxAttempts; i++) {
    const origin = origins[(startIdx + i) % origins.length];
    try {
      const upstream = await fetch(buildTargetUrl(origin), {
        method,
        headers: forwardHeaders,
        body: canRetryBody ? undefined : bufferedBody,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });

      const hasNext = i + 1 < maxAttempts;

      if (upstream.status === 429) {
        sawQuota = true;
        if (hasNext) continue;
        return jsonResponse({ ok: false, success: false, code: 'QUOTA_EXCEEDED', error: QUOTA_MSG }, 429, {
          'X-Origin-Node': origin,
        });
      }

      if (upstream.status === 404 && retryOn404 && hasNext) {
        lastResp = upstream;
        continue;
      }

      if (upstream.status === 502 || upstream.status === 503 || upstream.status === 504) {
        if (hasNext) {
          const cloneTxt = await upstream.clone().text().catch(() => '');
          if (cloneTxt.includes('LIVE_CAPACITY_FULL')) sawLiveFull = true;
          if (isQuotaText(cloneTxt)) sawQuota = true;
          lastResp = upstream;
          continue;
        }
      }

      const hdrs = decorateCorsHeaders(upstream.headers, { 'X-Origin-Node': origin });
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: hdrs,
      });
    } catch (err) {
      lastErr = err;
    }
  }

  if (sawLiveFull) {
    return jsonResponse({ ok: false, success: false, code: 'LIVE_CAPACITY_FULL', error: LIVE_FULL_MSG }, 503);
  }
  if (sawQuota) {
    return jsonResponse({ ok: false, success: false, code: 'QUOTA_EXCEEDED', error: QUOTA_MSG }, 429);
  }
  if (lastResp) {
    const hdrs = decorateCorsHeaders(lastResp.headers);
    return new Response(lastResp.body, {
      status: lastResp.status,
      statusText: lastResp.statusText,
      headers: hdrs,
    });
  }
  return jsonResponse({ ok: false, success: false, error: lastErr?.message || '中継先エラー' }, 502);
}

// caches.default 共有エッジキャッシュ（Range / refresh=1 時はバイパス + 同時リクエスト統合）
async function proxyEdgeCached(request, origins, buildTargetUrl, ctx, seedKey = '', ttlSec = 2, options = {}) {
  const url = new URL(request.url);
  const isGet = request.method.toUpperCase() === 'GET';
  const hasRange = request.headers.has('range');
  const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.has('refresh');
  const startIdx = seedKey ? hashPickIndex(seedKey, origins.length) : 0;

  if (!isGet || hasRange || forceRefresh || ttlSec <= 0) {
    return fetchWithOriginFailover(origins, buildTargetUrl, request, startIdx, options);
  }

  const cacheUrl = new URL(request.url);
  cacheUrl.searchParams.delete('_t');
  cacheUrl.searchParams.delete('vid');
  cacheUrl.searchParams.delete('viewerId');
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const cache = caches.default;

  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return new Response(cached.body, {
        status: cached.status,
        statusText: cached.statusText,
        headers: buildCacheableHeaders(cached.headers, { 'X-Edge-Cache': 'HIT' }),
      });
    }
  } catch {}

  const flightKey = cacheUrl.toString();
  if (!inFlightFetches.has(flightKey)) {
    const work = (async () => {
      try {
        const upstream = await fetchWithOriginFailover(origins, buildTargetUrl, request, startIdx, options);
        const buf = await upstream.arrayBuffer();
        return {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: Array.from(upstream.headers.entries()),
          body: buf,
        };
      } finally {
        setTimeout(() => inFlightFetches.delete(flightKey), 150);
      }
    })();
    inFlightFetches.set(flightKey, work);
  }

  const result = await inFlightFetches.get(flightKey);
  const cacheSec = result.status >= 200 && result.status < 300 ? ttlSec : 0;
  const response = new Response(result.body, {
    status: result.status,
    statusText: result.statusText,
    headers: buildCacheableHeaders(new Headers(result.headers), {
      'Cache-Control': cacheSec > 0 ? `public, max-age=${Math.min(cacheSec, 3600)}, s-maxage=${cacheSec}` : 'no-store',
      'X-Edge-Cache': 'MISS',
    }),
  });
  if (cacheSec > 0 && ctx?.waitUntil) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
  }
  return response;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x4000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isAllowedThumbUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host === '::1' ||
      host === '[::1]'
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function handleCachedThumbnailApi(request, url, origins, ctx) {
  const targetThumbUrl = String(url.searchParams.get('url') || '').trim();
  if (!targetThumbUrl || !isAllowedThumbUrl(targetThumbUrl)) {
    return jsonResponse({ ok: false, success: false, error: '有効なサムネイルURLを指定してください' }, 400);
  }

  const canonicalUrl = `${url.origin}${url.pathname}?url=${encodeURIComponent(targetThumbUrl)}`;
  const cacheKey = new Request(canonicalUrl, { method: 'GET' });
  const cache = caches.default;

  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return new Response(cached.body, {
        status: cached.status,
        statusText: cached.statusText,
        headers: buildCacheableHeaders(cached.headers, { 'X-Edge-Cache': 'HIT' }),
      });
    }
  } catch {}

  const ttlSec = 86400; // 24時間エッジキャッシュ
  const isBase64Route = url.pathname === '/api/thumb-base64' || url.pathname === '/api/nico-base64';
  const flightKey = `thumb:${canonicalUrl}`;

  if (!inFlightFetches.has(flightKey)) {
    const work = (async () => {
      try {
        // 1. まずWorkerエッジから直接取得を試行（Render負荷ゼロ＆超高速）
        try {
          const directRes = await fetch(targetThumbUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              'Referer': 'https://www.nicovideo.jp/',
            },
            redirect: 'follow',
            signal: AbortSignal.timeout(8000),
          });
          if (directRes.ok) {
            const ct = (directRes.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
            if (ct.startsWith('image/')) {
              const imgBuf = await directRes.arrayBuffer();
              if (imgBuf.byteLength > 0) {
                if (isBase64Route) {
                  const dataUrl = `data:${ct};base64,${arrayBufferToBase64(imgBuf)}`;
                  const payload = JSON.stringify({ ok: true, success: true, cached: false, edge: true, dataUrl });
                  return {
                    status: 200,
                    statusText: 'OK',
                    headers: [['Content-Type', 'application/json; charset=utf-8'], ['X-Origin-Node', 'cf-edge']],
                    body: new TextEncoder().encode(payload).buffer,
                  };
                }
                return {
                  status: 200,
                  statusText: 'OK',
                  headers: [['Content-Type', ct], ['X-Origin-Node', 'cf-edge']],
                  body: imgBuf,
                };
              }
            }
          }
        } catch {}

        // 2. 直接取得が失敗した場合はRenderノード群へフェイルオーバー
        const startIdx = hashPickIndex(targetThumbUrl, origins.length);
        const upstream = await fetchWithOriginFailover(
          origins,
          (origin) => `${origin}${url.pathname}?url=${encodeURIComponent(targetThumbUrl)}`,
          request,
          startIdx,
          { timeoutMs: 12000 }
        );
        const buf = await upstream.arrayBuffer();
        return {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: Array.from(upstream.headers.entries()),
          body: buf,
        };
      } finally {
        setTimeout(() => inFlightFetches.delete(flightKey), 150);
      }
    })();
    inFlightFetches.set(flightKey, work);
  }

  const result = await inFlightFetches.get(flightKey);
  const isSuccess = result.status >= 200 && result.status < 300;
  const response = new Response(result.body, {
    status: result.status,
    statusText: result.statusText,
    headers: buildCacheableHeaders(new Headers(result.headers), {
      'Cache-Control': isSuccess ? `public, max-age=3600, s-maxage=${ttlSec}` : 'no-store',
      'X-Edge-Cache': 'MISS',
    }),
  });
  if (isSuccess && ctx?.waitUntil) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
  }
  return response;
}

async function handleSearchConvertEdge(url) {
  const raw = String(url.searchParams.get('q') || '').trim().slice(0, 120);
  const hiraQuery = String(url.searchParams.get('hira') || raw).trim().slice(0, 120);
  if (!raw && !hiraQuery) {
    return jsonResponse({ ok: true, raw: '', hira: '', primary: '', candidates: [] });
  }

  const hiraClauses = hiraQuery.split(/\s+/).filter(Boolean).join(',');
  const hasKana = /[\u3041-\u309f\u30a1-\u30ff]/.test(hiraQuery);

  const fetchIme = async () => {
    if (!hasKana || !hiraClauses) return [];
    try {
      const resp = await fetch(
        `https://www.google.com/transliterate?langpair=ja-Hira|ja&text=${encodeURIComponent(hiraClauses)}`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (!resp.ok) return [];
      const data = await resp.json();
      if (!Array.isArray(data) || data.length === 0) return [];
      if (data.length === 1 && Array.isArray(data[0]?.[1])) {
        return data[0][1].map((s) => String(s)).filter(Boolean).slice(0, 8);
      }
      const hadSpace = /\s/.test(hiraQuery);
      const sep = hadSpace ? ' ' : '';
      const segChoices = data.map((seg) =>
        Array.isArray(seg?.[1]) && seg[1].length > 0
          ? seg[1].map((s) => String(s)).filter(Boolean)
          : [String(seg?.[0] || '')]
      );
      const out = [];
      for (let k = 0; k < 4; k++) {
        const joined = segChoices.map((c) => c[k] || c[0] || '').join(sep).trim();
        if (joined) out.push(joined);
      }
      for (let sIdx = 0; sIdx < segChoices.length; sIdx++) {
        for (let altIdx = 1; altIdx < Math.min(4, segChoices[sIdx].length); altIdx++) {
          const varied = segChoices.map((c, i) => (i === sIdx ? c[altIdx] : c[0] || '')).join(sep).trim();
          if (varied) out.push(varied);
        }
      }
      return Array.from(new Set(out)).filter(Boolean).slice(0, 10);
    } catch {
      return [];
    }
  };

  const fetchNicoSuggest = async (term) => {
    if (!term) return [];
    try {
      const resp = await fetch(`https://sug.search.nicovideo.jp/suggestion/complete/${encodeURIComponent(term)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) return [];
      const json = await resp.json();
      return Array.isArray(json?.candidates) ? json.candidates.map((c) => String(c)).filter(Boolean).slice(0, 12) : [];
    } catch {
      return [];
    }
  };

  const [imeList, nicoFromHira, nicoFromRaw] = await Promise.all([
    fetchIme(),
    fetchNicoSuggest(hiraQuery || raw),
    raw && raw !== hiraQuery ? fetchNicoSuggest(raw) : Promise.resolve([]),
  ]);
  const extraTargets = Array.from(new Set([imeList[0], imeList[1]].filter((t) => Boolean(t && t !== hiraQuery && t !== raw))));
  const nicoFromImeLists = extraTargets.length > 0 ? await Promise.all(extraTargets.map((t) => fetchNicoSuggest(t))) : [];

  const seen = new Set();
  const candidates = [];
  const pushCand = (text, kind) => {
    const clean = String(text || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    candidates.push({ text: clean, kind });
  };
  imeList.slice(0, 8).forEach((t) => pushCand(t, 'ime'));
  nicoFromImeLists.forEach((arr) => arr.forEach((t) => pushCand(t, 'nico')));
  nicoFromHira.forEach((t) => pushCand(t, 'nico'));
  nicoFromRaw.forEach((t) => pushCand(t, 'nico'));

  const primary = imeList[0] || nicoFromHira[0] || nicoFromRaw[0] || hiraQuery || raw;
  return jsonResponse(
    { ok: true, raw, hira: hiraQuery, primary, candidates: candidates.slice(0, 25) },
    200,
    { 'Cache-Control': 'public, max-age=300, s-maxage=300' }
  );
}

async function pingAllOriginsHealth(env) {
  const origins = getUpstreamOrigins(env);
  return Promise.all(
    origins.map(async (origin) => {
      const started = Date.now();
      try {
        const res = await fetch(`${origin}/api/health`, {
          method: 'GET',
          headers: { 'User-Agent': 'ZERO-Nico-Worker-KeepAlive/3.0' },
          signal: AbortSignal.timeout(8000),
        });
        const text = await res.text();
        return { origin, ok: res.ok, status: res.status, ms: Date.now() - started, body: text.slice(0, 200) };
      } catch (err) {
        return { origin, ok: false, status: 502, ms: Date.now() - started, error: err?.message || String(err) };
      }
    })
  );
}

function resolveApiSeedAndCacheTtl(path, url) {
  // 生放送HLS系 (1.5〜2秒キャッシュ・lvID一貫ハッシュ)
  if (path.startsWith('/api/nico/live/hls/') || path.startsWith('/api/tools/nikoniko/live/')) {
    const lvMatch = path.match(/\b(lv\d+)\b/i) || [null, url.searchParams.get('id') || 'live'];
    return { seed: `live:${String(lvMatch[1] || 'live').toLowerCase()}`, ttlSec: 2, retryOn404: false };
  }

  // 通常動画HLS系 (セグメントはRange無し時300秒キャッシュ・プレイリスト60秒)
  if (path === '/api/nico/hls/segment') {
    const id = String(url.searchParams.get('id') || 'vod').toLowerCase();
    return { seed: `nico:${id}`, ttlSec: 300, retryOn404: false };
  }
  if (path === '/api/nico/hls/proxy' || /^\/api\/nico\/hls\/[^/]+\/master\.m3u8$/i.test(path)) {
    const idMatch = path.match(/\/((?:sm|so|nm)\d+)\//i) || [null, url.searchParams.get('id') || 'vod'];
    return { seed: `nico:${String(idMatch[1] || 'vod').toLowerCase()}`, ttlSec: 60, retryOn404: false };
  }
  if (path === '/api/freemake/hls/master.m3u8' || path === '/api/freemake/hls/proxy') {
    const rawTarget = String(url.searchParams.get('url') || '');
    const nicoId = rawTarget.match(/\b((?:sm|so|nm)\d+)\b/i)?.[1]?.toLowerCase();
    return { seed: nicoId ? `nico:${nicoId}` : `hls:${rawTarget}`, ttlSec: 30, retryOn404: false };
  }

  // ダウンロードジョブ系 (404時は別Renderノードも探索)
  if (path.startsWith('/api/dl/')) {
    const jobIdMatch = path.match(/^\/api\/dl\/(?:progress|file|cancel|job|delete)\/([^/]+)/i);
    if (jobIdMatch?.[1]) {
      return { seed: `dljob:${jobIdMatch[1]}`, ttlSec: 0, retryOn404: true, timeoutMs: 60000 };
    }
    const targetUrl = String(url.searchParams.get('url') || '');
    const nicoId = targetUrl.match(/\b((?:sm|so|nm|lv)\d+)\b/i)?.[1]?.toLowerCase();
    return {
      seed: nicoId ? `nico:${nicoId}` : `dl:${Date.now()}`,
      ttlSec: 0,
      retryOn404: false,
      timeoutMs: 60000,
    };
  }

  // 読み取り専用メタデータ・検索・ランキング系 (短時間エッジキャッシュ)
  if (path === '/api/nico/ranking') {
    return { seed: `ranking:${url.search}`, ttlSec: 60, retryOn404: false };
  }
  if (path === '/api/nico/search') {
    return { seed: `search:${url.search}`, ttlSec: 45, retryOn404: false };
  }
  if (path === '/api/nico/live' || path === '/api/nico/live/search') {
    return { seed: `livesearch:${url.search}`, ttlSec: 15, retryOn404: false };
  }

  const targetOrId =
    url.searchParams.get('id') ||
    url.searchParams.get('url') ||
    path.match(/\/((?:sm|so|nm|lv)\d+)\b/i)?.[1] ||
    '';
  const nicoIdFromTarget = String(targetOrId).match(/\b((?:sm|so|nm|lv)\d+)\b/i)?.[1]?.toLowerCase();

  if (/^\/api\/nico\/(video|related|comments|tree)\//i.test(path)) {
    return { seed: nicoIdFromTarget ? `nico:${nicoIdFromTarget}` : `meta:${path}`, ttlSec: 30, retryOn404: false };
  }
  if (/^\/api\/nico\/(user|mylist|seiga|dic)\//i.test(path)) {
    return { seed: `meta:${path}${url.search}`, ttlSec: 60, retryOn404: false };
  }

  const fallbackSeed = nicoIdFromTarget
    ? `nico:${nicoIdFromTarget}`
    : `${path}:${url.searchParams.get('q') || targetOrId || Date.now()}`;
  return { seed: fallbackSeed, ttlSec: 0, retryOn404: false };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' } });
    }
    const url = new URL(request.url);
    const path = url.pathname;
    const origins = getUpstreamOrigins(env);

    // 1. Worker単体ヘルスチェック（東京エッジ応答）
    if (path === '/' || path === '/health') {
      return jsonResponse({
        ok: true,
        status: 'ok',
        version: '3.0',
        service: 'zero-nico-worker',
        edge: request.cf?.colo || 'CF',
        renderOrigins: origins,
      });
    }

    // 2. 全Render・Vercelサーバーの稼働確認＆起こし用
    if (path === '/ping-render') {
      const results = await pingAllOriginsHealth(env);
      const anyOk = results.some((r) => r.ok);
      return jsonResponse({ ok: anyOk, count: results.length, results }, anyOk ? 200 : 502);
    }

    // 3. サムネイルAPI（エッジ直接取得 + 24時間 caches.default キャッシュ）
    if (path === '/api/thumb' || path === '/api/thumb-base64' || path === '/api/nico-base64') {
      return handleCachedThumbnailApi(request, url, origins, ctx);
    }

    // 4. 生放送短縮ルート master.m3u8 (2秒共有キャッシュ + 4台Renderハッシュ分散)
    const masterMatch = path.match(/^\/live\/([^/]+)\/master\.m3u8$/i);
    if (masterMatch) {
      const liveId = decodeURIComponent(masterMatch[1]);
      return proxyEdgeCached(
        request,
        origins,
        (origin) => `${origin}/api/tools/nikoniko/live/${encodeURIComponent(liveId)}/master.m3u8${url.search}`,
        ctx,
        `live:${liveId.toLowerCase()}`,
        2
      );
    }

    // 5. 生放送短縮ルート HLS セグメント・サブプレイリスト (2秒共有キャッシュ)
    const proxyMatch = path.match(/^\/live\/([^/]+)\/proxy$/i);
    if (proxyMatch) {
      const liveId = decodeURIComponent(proxyMatch[1]);
      const params = new URLSearchParams(url.search);
      if (!params.get('id')) params.set('id', liveId);
      const qs = params.toString();
      return proxyEdgeCached(
        request,
        origins,
        (origin) => `${origin}/api/nico/live/hls/proxy?${qs}`,
        ctx,
        `live:${liveId.toLowerCase()}`,
        2
      );
    }

    // 6. 漢字・検索変換（Google日本語IME＋ニコニコ公式サジェストをWorkerエッジで直接処理）
    if (path === '/api/search/convert') {
      return handleSearchConvertEdge(url);
    }

    // 7. VOD stream-info エッジキャッシュ（60秒・生放送lvは除外）
    if (path === '/api/freemake/stream-info' && request.method.toUpperCase() === 'GET') {
      const targetParam = String(url.searchParams.get('url') || '');
      const isLiveTarget = /\blv\d+\b/i.test(targetParam);
      const nicoMatch = targetParam.match(/\b((?:sm|so|nm|lv)\d+)\b/i);
      const seed = nicoMatch
        ? (isLiveTarget ? `live:${nicoMatch[1].toLowerCase()}` : `nico:${nicoMatch[1].toLowerCase()}`)
        : `stream:${targetParam}`;
      if (!isLiveTarget && !url.searchParams.has('refresh')) {
        return proxyEdgeCached(
          request,
          origins,
          (origin) => `${origin}${path}${url.search}`,
          ctx,
          seed,
          60
        );
      }
      return fetchWithOriginFailover(
        origins,
        (origin) => `${origin}${path}${url.search}`,
        request,
        hashPickIndex(seed, origins.length)
      );
    }

    // 8. 一般API全転送（一貫ハッシュ＋自動フェイルオーバー＋適切なエッジキャッシュ）
    if (path.startsWith('/api/')) {
      const { seed, ttlSec, retryOn404, timeoutMs } = resolveApiSeedAndCacheTtl(path, url);
      if (ttlSec > 0 && request.method.toUpperCase() === 'GET') {
        return proxyEdgeCached(
          request,
          origins,
          (origin) => `${origin}${path}${url.search}`,
          ctx,
          seed,
          ttlSec,
          { retryOn404, timeoutMs }
        );
      }
      return fetchWithOriginFailover(
        origins,
        (origin) => `${origin}${path}${url.search}`,
        request,
        hashPickIndex(seed, origins.length),
        { retryOn404, timeoutMs }
      );
    }

    return jsonResponse({ ok: false, error: 'Not Found', path }, 404);
  },

  // Render 4台の15分スリープ防止 Cron Trigger (*/10 * * * *)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(pingAllOriginsHealth(env));
  },
};
