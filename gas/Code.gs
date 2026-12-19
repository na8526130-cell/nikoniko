/**
 * ZERO-ニコ動 Google Apps Script (GAS) Web App サーバーコード (最新版)
 * ファイル名: Code.gs (または コード.gs)
 * 同じプロジェクト内に「index.html」（/gas/index.html）を作成し、
 * 「デプロイ」→「新しいデプロイ」→「ウェブアプリ」から公開してください。
 */

var UPSTREAM_ORIGINS = [
  'https://niconico.i21018775.workers.dev',
  'https://niconico.ha3838522.workers.dev',
  'https://nikoniko-twn2.onrender.com',
  'https://nikoniko-ju6x.onrender.com',
  'https://nikoniko-4.onrender.com',
  'https://nikoniko-dass.onrender.com'
];

// 先頭4ノード（Worker #1/#2 + Render #4/#3）を優先分散対象とし、残りはフォールバック
var PRIMARY_ACTIVE_COUNT = 4;

function doGet(e) {
  var template = HtmlService.createHtmlOutputFromFile('index');
  return template
    .setTitle('ZERO-ニコ動')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0, viewport-fit=cover')
    .addMetaTag('color-scheme', 'light dark')
    .addMetaTag('theme-color', '#7a7a7a')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function hashPickIndex_(seed, len) {
  if (len <= 1) return 0;
  var h = 2166136261;
  var str = String(seed || '');
  for (var i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul ? Math.imul(h, 16777619) : (h * 16777619) | 0;
  }
  return Math.abs(h) % len;
}

function isBinaryContentType_(ct) {
  var low = String(ct || '').toLowerCase();
  return (
    low.indexOf('image/') === 0 ||
    low.indexOf('video/') === 0 ||
    low.indexOf('audio/') === 0 ||
    low.indexOf('font/') === 0 ||
    low.indexOf('application/octet-stream') === 0 ||
    low.indexOf('binary/octet-stream') === 0 ||
    low.indexOf('application/mp4') === 0 ||
    low.indexOf('application/mp2t') === 0
  );
}

function extractQueryParam_(path, name) {
  var qIdx = path.indexOf('?');
  if (qIdx < 0) return '';
  var pairs = path.slice(qIdx + 1).split('&');
  for (var i = 0; i < pairs.length; i++) {
    var eq = pairs[i].indexOf('=');
    var k = eq >= 0 ? decodeURIComponent(pairs[i].slice(0, eq).replace(/\+/g, ' ')) : decodeURIComponent(pairs[i]);
    if (k === name) {
      return eq >= 0 ? decodeURIComponent(pairs[i].slice(eq + 1).replace(/\+/g, ' ')) : '';
    }
  }
  return '';
}

function directGasThumbBase64_(targetThumbUrl) {
  if (!/^https?:\/\//i.test(targetThumbUrl)) return null;
  var res = UrlFetchApp.fetch(targetThumbUrl, {
    muteHttpExceptions: true,
    followRedirects: true,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Referer': 'https://www.nicovideo.jp/'
    }
  });
  var code = res.getResponseCode();
  if (code < 200 || code >= 300) return null;
  var headers = res.getHeaders();
  var ct = String(headers['Content-Type'] || headers['content-type'] || 'image/jpeg').split(';')[0].trim().toLowerCase();
  if (ct.indexOf('image/') !== 0) return null;
  var b64 = Utilities.base64Encode(res.getContent());
  return {
    status: 200,
    ok: true,
    contentType: 'application/json; charset=utf-8',
    isBase64: false,
    body: JSON.stringify({
      ok: true,
      success: true,
      cached: false,
      gasDirect: true,
      dataUrl: 'data:' + ct + ';base64,' + b64
    })
  };
}

/**
 * フロントエンド apiFetch() からの GAS サーバーサイド中継 (UrlFetchApp)
 * ブラウザから直接 Worker/Render に接続できない環境でも Google サーバー経由で通信可能
 */
function gasApiProxy(path, method, headersObj, bodyText) {
  var cleanPath = String(path || '');
  if (cleanPath.indexOf('/api/') !== 0) {
    return {
      status: 400,
      ok: false,
      contentType: 'application/json; charset=utf-8',
      isBase64: false,
      body: JSON.stringify({ ok: false, error: 'Invalid API path' })
    };
  }

  var httpMethod = String(method || 'GET').toUpperCase();
  var pathname = cleanPath.split('?')[0];

  if (pathname === '/api/health' && httpMethod === 'GET') {
    return {
      status: 200,
      ok: true,
      contentType: 'application/json; charset=utf-8',
      isBase64: false,
      body: JSON.stringify({ ok: true, status: 'ok', runtime: 'gas', upstreams: UPSTREAM_ORIGINS.length })
    };
  }

  // 軽量レスポンスのみ ScriptCache に一時キャッシュ (60秒)
  var cache = CacheService.getScriptCache();
  var isCacheableGet =
    httpMethod === 'GET' &&
    (pathname === '/api/thumb-base64' ||
      pathname === '/api/nico-base64' ||
      pathname === '/api/nico/ranking' ||
      pathname === '/api/subtitles' ||
      pathname.indexOf('/api/nico/video/') === 0 ||
      (pathname === '/api/freemake/stream-info' && !/\blv\d+\b/i.test(cleanPath)));
  var cacheKey = isCacheableGet
    ? 'znp2_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, cleanPath)).slice(0, 40)
    : '';

  if (cacheKey) {
    try {
      var cachedRaw = cache.get(cacheKey);
      if (cachedRaw) {
        return JSON.parse(cachedRaw);
      }
    } catch (e) {}
  }

  var activeCount = Math.min(PRIMARY_ACTIVE_COUNT, UPSTREAM_ORIGINS.length);
  var nicoMatch = cleanPath.match(/((?:sm|so|nm|lv)\d+)/i);
  var startIdx = nicoMatch ? hashPickIndex_(nicoMatch[1].toLowerCase(), activeCount) : 0;

  var orderIndices = [];
  for (var a = 0; a < activeCount; a++) {
    orderIndices.push((startIdx + a) % activeCount);
  }
  for (var b = activeCount; b < UPSTREAM_ORIGINS.length; b++) {
    orderIndices.push(b);
  }

  var reqHeaders = {
    'User-Agent': 'ZERO-Nico-GAS/2.0'
  };
  if (headersObj && typeof headersObj === 'object') {
    for (var hk in headersObj) {
      if (Object.prototype.hasOwnProperty.call(headersObj, hk)) {
        var lowKey = String(hk).toLowerCase();
        if (lowKey === 'content-type' || lowKey === 'accept' || lowKey === 'range' || lowKey === 'x-viewer-id') {
          reqHeaders[hk] = String(headersObj[hk]);
        }
      }
    }
  }

  var lastPayload = null;
  for (var i = 0; i < orderIndices.length; i++) {
    var origin = UPSTREAM_ORIGINS[orderIndices[i]];
    var targetUrl = origin + cleanPath;
    try {
      var fetchOpts = {
        method: httpMethod.toLowerCase(),
        muteHttpExceptions: true,
        followRedirects: true,
        headers: reqHeaders
      };
      if (httpMethod !== 'GET' && httpMethod !== 'HEAD' && bodyText) {
        fetchOpts.payload = String(bodyText);
        if (!reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
          fetchOpts.contentType = 'application/json';
        }
      }

      var resp = UrlFetchApp.fetch(targetUrl, fetchOpts);
      var status = resp.getResponseCode();
      var respHeaders = resp.getHeaders();
      var rawCt = respHeaders['Content-Type'] || respHeaders['content-type'] || 'application/json; charset=utf-8';
      var ct = String(Array.isArray(rawCt) ? rawCt[0] : rawCt);
      var isBin = isBinaryContentType_(ct);
      var payload = {
        status: status,
        ok: status >= 200 && status < 300,
        contentType: ct,
        isBase64: isBin,
        body: isBin ? Utilities.base64Encode(resp.getContent()) : resp.getContentText('UTF-8')
      };

      if (status >= 200 && status < 300) {
        if (cacheKey && !isBin && payload.body && payload.body.length < 90000) {
          try {
            cache.put(cacheKey, JSON.stringify(payload), 60);
          } catch (ce) {}
        }
        return payload;
      }
      lastPayload = payload;
      var retryable404 =
        status === 404 &&
        pathname.indexOf('/api/dl/progress/') !== 0 &&
        pathname.indexOf('/api/dl/file/') !== 0 &&
        pathname.indexOf('/api/nico/dic/') !== 0 &&
        pathname.indexOf('/api/nico/seiga/') !== 0;
      if (!retryable404 && status !== 502 && status !== 503 && status !== 504 && status !== 429) {
        break;
      }
    } catch (err) {
      lastPayload = {
        status: 502,
        ok: false,
        contentType: 'application/json; charset=utf-8',
        isBase64: false,
        body: JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) })
      };
    }
  }

  // サムネイル Base64 フォールバック（GAS サーバー直接取得）
  if ((pathname === '/api/thumb-base64' || pathname === '/api/nico-base64') && httpMethod === 'GET') {
    try {
      var thumbTarget = extractQueryParam_(cleanPath, 'url');
      var directThumb = directGasThumbBase64_(thumbTarget);
      if (directThumb) return directThumb;
    } catch (te) {}
  }

  return lastPayload || {
    status: 502,
    ok: false,
    contentType: 'application/json; charset=utf-8',
    isBase64: false,
    body: JSON.stringify({ ok: false, error: 'GAS中継先から応答がありませんでした' })
  };
}

/**
 * 任意: 時間主導型トリガー（10分ごと）に設定すると Render サーバーを常時起動状態に保てます
 * 手動実行すると各中継サーバーのステータスがログに出力されます
 */
function gasWarmOrigins() {
  var reqs = UPSTREAM_ORIGINS.map(function (origin) {
    return {
      url: origin + (origin.indexOf('workers.dev') !== -1 ? '/health' : '/api/health'),
      method: 'get',
      muteHttpExceptions: true
    };
  });
  var resps = UrlFetchApp.fetchAll(reqs);
  var summary = [];
  for (var i = 0; i < UPSTREAM_ORIGINS.length; i++) {
    var code = resps[i] ? resps[i].getResponseCode() : 0;
    summary.push({ origin: UPSTREAM_ORIGINS[i], status: code, ok: code >= 200 && code < 300 });
  }
  Logger.log(JSON.stringify(summary));
  return summary;
}

