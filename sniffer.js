const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const targetUrl = process.env.TARGET_URL;
const outputFile = path.resolve(process.cwd(), process.env.OUTPUT_FILE || 'api_results.json');
const scrollRounds = Number(process.env.SCROLL_ROUNDS || 4);
const waitAfterLoadMs = Number(process.env.WAIT_MS || 4000);

if (!targetUrl) {
  console.error('Thiếu biến môi trường TARGET_URL');
  process.exit(1);
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function run() {
  const capturedMap = new Map();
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

        const headers = response.headers();
        const contentType = (headers['content-type'] || '').toLowerCase();
        const url = response.url();
        const method = request.method();
        const status = response.status();

        const rawBody = await response.text();
        if (!rawBody) return;

        const isJsonHeader = contentType.includes('application/json') || contentType.includes('+json');
        const parsedJson = tryParseJson(rawBody);

        if (!isJsonHeader && parsedJson === null) return;

        const key = `${method}::${url}`;
        const entry = {
          method,
          url,
          status,
          contentType: headers['content-type'] || '',
          requestHeaders: request.headers(),
          postData: request.postData() || null,
          json: parsedJson !== null ? parsedJson : rawBody
        };

        // Ghi đè bản mới nhất cho cùng method + url để tránh trùng lặp
        capturedMap.set(key, entry);
      } catch {
        // Bỏ qua các response không đọc được body (redirect, stream...)
      }
    });

    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });

    await page.waitForTimeout(waitAfterLoadMs);

    // Cuộn trang từng bước để kích hoạt các API lazy-load
    for (let i = 0; i < scrollRounds; i++) {
      await page.evaluate(() => {
        window.scrollBy(0, Math.floor(window.innerHeight * 0.85));
      });
      await page.waitForTimeout(1500);
    }

    const endpoints = Array.from(capturedMap.values());

    const resultPayload = {
      scannedAt: new Date().toISOString(),
      targetUrl,
      totalEndpoints: endpoints.length,
      endpoints
    };

    // Ghi đè hoàn toàn vào 1 file duy nhất (xóa nội dung cũ trước đó)
    fs.writeFileSync(outputFile, JSON.stringify(resultPayload, null, 2), 'utf8');
    console.log(`Đã lưu ${endpoints.length} endpoint JSON vào ${outputFile}`);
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
