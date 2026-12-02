import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';

const BLOG_ORIGIN = 'https://pagcham56.blog.fc2.com';
const MAX_ITEMS = 20;
const FETCH_LIMIT = 25;
const META_TTL_MS = 6 * 60 * 60 * 1000; // 6時間
const OUTPUT_PATH = path.resolve('public/ranking.json');

async function main() {
  const { GA4_PROPERTY_ID, GA4_CLIENT_EMAIL, GA4_PRIVATE_KEY } = process.env;
  if (!GA4_PROPERTY_ID || !GA4_CLIENT_EMAIL || !GA4_PRIVATE_KEY) {
    throw new Error('環境変数（GA4_PROPERTY_ID / GA4_CLIENT_EMAIL / GA4_PRIVATE_KEY）が不足しています');
  }

  const prevMemo = loadPreviousMemo(OUTPUT_PATH);
  const requestMemo = new Map();
  const token = await getGoogleAccessToken(GA4_CLIENT_EMAIL, GA4_PRIVATE_KEY);
  const lastMonthRange = getLastMonthRangeJST();

  const [dayPaths, weekPaths, monthPaths, lastMonthPaths] = await Promise.all([
    fetchGa4TopPaths(token, GA4_PROPERTY_ID, 'yesterday', 'today'),
    fetchGa4TopPaths(token, GA4_PROPERTY_ID, '7daysAgo', 'today'),
    fetchGa4TopPaths(token, GA4_PROPERTY_ID, '30daysAgo', 'today'),
    fetchGa4TopPaths(token, GA4_PROPERTY_ID, lastMonthRange.startDate, lastMonthRange.endDate),
  ]);

  const [day, week, month, lastMonth] = await Promise.all([
    hydrateArticles(dayPaths, prevMemo, requestMemo),
    hydrateArticles(weekPaths, prevMemo, requestMemo),
    hydrateArticles(monthPaths, prevMemo, requestMemo),
    hydrateArticles(lastMonthPaths, prevMemo, requestMemo),
  ]);

  const payload = {
    updatedAt: new Date().toISOString(),
    day: day.filter((a) => a.title).slice(0, MAX_ITEMS),
    week: week.filter((a) => a.title).slice(0, MAX_ITEMS),
    month: month.filter((a) => a.title).slice(0, MAX_ITEMS),
    lastMonth: lastMonth.filter((a) => a.title).slice(0, MAX_ITEMS),
  };

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(payload), 'utf8');
  console.log('Saved ranking.json successfully.');
}

function loadPreviousMemo(filePath) {
  const memo = new Map();
  if (!fs.existsSync(filePath)) return memo;
  try {
    const prev = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const now = Date.now();
    for (const key of ['day', 'week', 'month', 'lastMonth']) {
      for (const item of prev[key] || []) {
        if (item.url && item.title && item.cachedAt && now - item.cachedAt < META_TTL_MS) {
          memo.set(item.url, { title: item.title, image: item.image || '', cachedAt: item.cachedAt });
        }
      }
    }
  } catch {
    // 初回や破損時は無視して再取得
  }
  return memo;
}

function getLastMonthRangeJST() {
  const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const firstOfThisMonth = new Date(Date.UTC(nowJst.getUTCFullYear(), nowJst.getUTCMonth(), 1));
  const lastOfPrev = new Date(firstOfThisMonth.getTime() - 86400000);
  const y = lastOfPrev.getUTCFullYear();
  const m = String(lastOfPrev.getUTCMonth() + 1).padStart(2, '0');
  const d = String(lastOfPrev.getUTCDate()).padStart(2, '0');
  return { startDate: `${y}-${m}-01`, endDate: `${y}-${m}-${d}` };
}

async function fetchGa4TopPaths(token, propertyId, startDate, endDate) {
  const endpoint = `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      dateRanges: [{ startDate, endDate }],
      dimensions: [{ name: 'pagePath' }],
      metrics: [{ name: 'screenPageViews' }],
      orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
      limit: 60,
    }),
  });

  if (!res.ok) {
    throw new Error(`GA4 API Error (${res.status}): ${await res.text()}`);
  }

  const json = await res.json();
  const counts = new Map();
  for (const row of json.rows || []) {
    const rawPath = row.dimensionValues?.[0]?.value || '';
    const cleanPath = rawPath.split('?')[0].split('#')[0];
    if (!/^\/blog-entry-\d+\.html$/.test(cleanPath)) continue;
    const views = Number(row.metricValues?.[0]?.value || 0);
    counts.set(cleanPath, (counts.get(cleanPath) || 0) + views);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, FETCH_LIMIT)
    .map(([pathName, views]) => ({ pathName, views }));
}

async function hydrateArticles(items, prevMemo, requestMemo) {
  return Promise.all(
    items.map(async ({ pathName, views }) => {
      const fullUrl = `${BLOG_ORIGIN}${pathName}`;
      if (!requestMemo.has(fullUrl)) {
        requestMemo.set(
          fullUrl,
          (async () => {
            if (prevMemo.has(fullUrl)) return prevMemo.get(fullUrl);
            const meta = await fetchArticleMeta(fullUrl);
            if (meta && meta.title) {
              return { ...meta, cachedAt: Date.now() };
            }
            return { title: '', image: '', cachedAt: 0 };
          })()
        );
      }
      const meta = await requestMemo.get(fullUrl);
      return {
        url: fullUrl,
        title: meta.title || '',
        image: meta.image || '',
        views,
        cachedAt: meta.cachedAt || 0,
      };
    })
  );
}

async function fetchArticleMeta(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'SekalogRankingBot/1.0' } });
    if (!res.ok) return null;
    const html = await res.text();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    let title = titleMatch ? decodeHtml(titleMatch[1].trim()) : '';
    if (!title) title = extractMeta(html, 'og:title');
    title = title.replace(/\s*[-:：]\s*セカログ\s*-\s*海外の反応まとめ\s*$/, '').trim();
    const image = extractMeta(html, 'og:image');
    return { title, image };
  } catch {
    return null;
  }
}

function extractMeta(html, prop) {
  const re1 = new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"']*)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${prop}["']`, 'i');
  const m = html.match(re1) || html.match(re2);
  return m ? decodeHtml(m[1].trim()) : '';
}

function decodeHtml(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

async function getGoogleAccessToken(clientEmail, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: clientEmail,
      scope: 'https://www.googleapis.com/auth/analytics.readonly',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
    })
  );
  const unsignedJwt = `${header}.${claim}`;
  const key = await importPrivateKey(privateKeyPem);
  const signature = await webcrypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(unsignedJwt)
  );
  const jwt = `${unsignedJwt}.${base64UrlEncode(signature)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  if (!res.ok) throw new Error(`Google Auth Error (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.access_token;
}

async function importPrivateKey(pem) {
  const normalized = pem.replace(/\\n/g, '\n');
  const match = normalized.match(/-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/);
  if (!match) throw new Error('PEM形式が見つかりません');
  const body = match[1].replace(/[^A-Za-z0-9+/=]/g, '');
  const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return webcrypto.subtle.importKey(
    'pkcs8',
    bytes.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
