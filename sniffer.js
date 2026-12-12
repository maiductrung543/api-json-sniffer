const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const targetUrl = process.env.TARGET_URL;
const outputFile = path.resolve(process.cwd(), process.env.OUTPUT_FILE || 'api_results.json');
const m3uOutputFile = path.resolve(process.cwd(), process.env.M3U_OUTPUT_FILE || 'channels.m3u');
const scrollRounds = Number(process.env.SCROLL_ROUNDS || 4);
const waitAfterLoadMs = Number(process.env.WAIT_MS || 4000);

// Danh sách host nhiễu mặc định (consent, tracking/event, locale, vendorlist).
// Có thể ghi đè qua biến môi trường IGNORE_HOSTS (cách nhau bởi dấu phẩy), ví dụ: "a.com,b.com"
const DEFAULT_IGNORED_HOSTS = [
  'cdn.privacy-mgmt.com',
  'privacy-mgmt.com',
  'webed.dm-event.net',
  'dm-event.net',
  'vendorlist.dmcdn.net'
];

const EXTRA_IGNORED_HOSTS = (process.env.IGNORE_HOSTS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const IGNORED_HOSTS = Array.from(new Set([...DEFAULT_IGNORED_HOSTS, ...EXTRA_IGNORED_HOSTS]));

if (!targetUrl) {
  console.error('Thiếu biến môi trường TARGET_URL');
  process.exit(1);
}

const TITLE_KEYS = ['title', 'name', 'channel_name', 'channelName', 'tvg_name', 'tvgName', 'label'];
const LOGO_KEYS = ['logo', 'tvg_logo', 'tvgLogo', 'icon', 'image', 'img', 'thumb', 'thumbnail', 'poster', 'avatar'];
const STREAM_KEYS = ['url', 'stream_url', 'streamUrl', 'play_url', 'playUrl', 'm3u8', 'link', 'src', 'source', 'manifest', 'hls'];

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isIgnoredUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();

    if (IGNORED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
      return true;
    }

    // Bỏ qua các file ngôn ngữ/locale JSON lớn không chứa dữ liệu kênh/luồng
    if (/\/dmp\.locale-[^/]+\.json$/i.test(pathname) || /\/locales?\/[^/]+\.json$/i.test(pathname)) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

function isLikelyUrl(val, baseUrl) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return null;
  }
}

function isLikelyLogo(urlStr) {
  return (
    /\.(png|jpe?g|webp|gif|svg|ico)(\?.*)?$/i.test(urlStr) ||
    /\/(logo|icon|avatar|thumb|thumbnail|poster|img|image)s?\b/i.test(urlStr)
  );
}

function isLikelyStream(urlStr) {
  return (
    /\.(m3u8|m3u|mpd|ts|mp4|flv|aac)(\?.*)?$/i.test(urlStr) ||
    /(\.m3u8|\.mpd|playlist|stream|live|hls|manifest)/i.test(urlStr)
  );
}

function extractChannelCandidates(node, pageUrl, results = [], currentContext = {}) {
  if (!node || typeof node !== 'object') return results;

  if (Array.isArray(node)) {
    for (const item of node) {
      extractChannelCandidates(item, pageUrl, results, currentContext);
    }
    return results;
  }

  let title = currentContext.title || null;
  let logo = currentContext.logo || null;
  let streamUrl = currentContext.streamUrl || null;

  for (const [rawKey, val] of Object.entries(node)) {
    const key = rawKey.toLowerCase();

    if (!title && TITLE_KEYS.includes(rawKey) && typeof val === 'string' && val.trim()) {
      title = val.trim();
    } else if (!title && TITLE_KEYS.some((k) => key.includes(k.toLowerCase())) && typeof val === 'string' && val.trim()) {
      title = val.trim();
    }

    const resolvedUrl = isLikelyUrl(val, pageUrl);
    if (resolvedUrl) {
      if (!logo && (LOGO_KEYS.includes(rawKey) || isLikelyLogo(resolvedUrl))) {
        logo = resolvedUrl;
      }
      if (!streamUrl && (STREAM_KEYS.includes(rawKey) || isLikelyStream(resolvedUrl))) {
        streamUrl = resolvedUrl;
      }
    }
  }

  const nextContext = {
    title: title || currentContext.title || null,
    logo: logo || currentContext.logo || null,
    streamUrl: streamUrl || currentContext.streamUrl || null
  };

  if (nextContext.title || nextContext.streamUrl) {
    results.push({
      title: nextContext.title || 'Unknown Channel',
      logo: nextContext.logo || '',
      streamUrl: nextContext.streamUrl || ''
    });
  }

  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') {
      extractChannelCandidates(val, pageUrl, results, nextContext);
    }
  }

  return results;
}

function buildM3uContent(items) {
  const lines = ['#EXTM3U'];
  for (const item of items) {
    if (!item.streamUrl) continue;
    const safeTitle = String(item.title || 'Channel').replace(/[\r\n]+/g, ' ').trim();
    const logoAttr = item.logo ? ` tvg-logo="${item.logo.replace(/"/g, '')}"` : '';
    lines.push(`#EXTINF:-1${logoAttr},${safeTitle}`);
    lines.push(item.streamUrl);
  }
  return lines.join('\n') + '\n';
}

async function run() {
  const capturedMap = new Map();
  const extractedMap = new Map();
  let browser;

  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const context = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    });

    const page = await context.newPage();

    page.on('response', async (response) => {
      try {
        const request = response.request();
        const resourceType = request.resourceType();
        if (resourceType !== 'xhr' && resourceType !== 'fetch') return;

        const url = response.url();
        if (isIgnoredUrl(url)) return;

        const headers = response.headers();
        const contentType = (headers['content-type'] || '').toLowerCase();
        const method = request.method();
        const status = response.status();

        const rawBody = await response.text();
        if (!rawBody) return;

        const isJsonHeader = contentType.includes('application/json') || contentType.includes('+json');
        const parsedJson = tryParseJson(rawBody);
        const isM3uText =
          rawBody.includes('#EXTM3U') ||
          contentType.includes('mpegurl') ||
          /\.m3u8?(\?|$)/i.test(url);

        if (!isJsonHeader && parsedJson === null && !isM3uText) return;

        const postData = request.postData() || null;
        const key = `${method}::${url}::${postData || ''}`;

        const entry = {
          method,
          url,
          status,
          contentType: headers['content-type'] || '',
          requestHeaders: request.headers(),
          postData,
          json: parsedJson !== null ? parsedJson : rawBody
        };

        capturedMap.set(key, entry);

        if (parsedJson !== null) {
          const candidates = extractChannelCandidates(parsedJson, targetUrl);
          for (const c of candidates) {
            const dedupeKey = `${c.title}::${c.streamUrl}::${c.logo}`;
            if (!extractedMap.has(dedupeKey)) {
              extractedMap.set(dedupeKey, { ...c, sourceApi: url });
            }
          }
        }
      } catch {
        // Bỏ qua các response không đọc được body (redirect, stream...)
      }
    });

    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });

    await page.waitForTimeout(waitAfterLoadMs);

    for (let i = 0; i < scrollRounds; i++) {
      await page.evaluate(() => {
        window.scrollBy(0, Math.floor(window.innerHeight * 0.85));
      });
      await page.waitForTimeout(1500);
    }

    const endpoints = Array.from(capturedMap.values());
    const extractedChannels = Array.from(extractedMap.values());

    const resultPayload = {
      scannedAt: new Date().toISOString(),
      targetUrl,
      ignoredHosts: IGNORED_HOSTS,
      totalEndpoints: endpoints.length,
      totalExtractedCandidates: extractedChannels.length,
      extractedChannels,
      endpoints
    };

    fs.writeFileSync(outputFile, JSON.stringify(resultPayload, null, 2), 'utf8');
    fs.writeFileSync(m3uOutputFile, buildM3uContent(extractedChannels), 'utf8');

    console.log(`Đã lưu ${endpoints.length} endpoint vào ${outputFile}`);
    console.log(`Đã dò được ${extractedChannels.length} mục ứng viên và xuất M3U ra ${m3uOutputFile}`);
  } finally {
    if (browser) {
      await browser.close();
    }
  }
}

run().catch((err) => {
  console.error('Lỗi khi quét:', err);
  process.exit(1);
});
