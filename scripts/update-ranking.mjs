import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';

const BLOG_ORIGIN = 'https://pagcham56.blog.fc2.com';
const MAX_ITEMS = 20;    // 1期間あたりの表示件数
const FETCH_LIMIT = 25;  // 取得に失敗する記事に備えて、多めに取る
const CONCURRENCY = 5;   // FC2への同時アクセス数
const OUTPUT_PATH = path.resolve('public/ranking.json');

// 記事のタイトル・画像は、1日1回(日本時間の午前3時台)だけ、全記事を取り直す。
// それ以外の実行では、前回のranking.jsonの内容を使い回す。手動実行でも、取り直せる。
const utcHour = new Date().getUTCHours();
const REFRESH_ALL = process.env.FORCE_REFRESH === '1' || (utcHour >= 18 && utcHour < 20);

async function main() {
  const { GA4_PROPERTY_ID, GA4_CLIENT_EMAIL, GA4_PRIVATE_KEY } = process.env;
  if (!GA4_PROPERTY_ID || !GA4_CLIENT_EMAIL || !GA4_PRIVATE_KEY) {
    throw new Error('環境変数（GA4_PROPERTY_ID / GA4_CLIENT_EMAIL / GA4_PRIVATE_KEY）が不足しています');
  }

  const prevMemo = REFRESH_ALL ? new Map() : loadPreviousMemo(OUTPUT_PATH);
  const token = await getGoogleAccessToken(GA4_CLIENT_EMAIL, GA4_PRIVATE_KEY);
  const lastMonth = getLastMonthRangeJST();

  const ranges = {
    day: ['yesterday', 'today'],
    week: ['7daysAgo', 'today'],
    month: ['30daysAgo', 'today'],
    lastMonth: [lastMonth.startDate, lastMonth.endDate],
    popular90: ['90daysAgo', 'today'],
    topDay: ['3daysAgo', 'today'],
    topWeek: ['10daysAgo', 'today'],
  };
  const keys = Object.keys(ranges);

  const lists = await Promise.all(
    keys.map((k) => fetchGa4TopPaths(token, GA4_PROPERTY_ID, ranges[k][0], ranges[k][1]))
  );

  // 4つの期間の記事をまとめて、重複なしで、1回ずつだけ調べる
  const metas = await resolveMetas([...new Set(lists.flat())], prevMemo);

  const payload = {};
  keys.forEach((k, i) => {
    payload[k] = lists[i]
      .filter((p) => metas.get(p))
      .slice(0, MAX_ITEMS)
      .map((p) => ({ url: BLOG_ORIGIN + p, title: metas.get(p).title, image: metas.get(p).image }));
  });

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(payload), 'utf8');
  console.log('Saved ranking.json', Object.fromEntries(keys.map((k) => [k, payload[k].length])), { REFRESH_ALL });
}

// 前回のranking.jsonに載っている記事の、タイトル・画像を使い回す
function loadPreviousMemo(filePath) {
  const memo = new Map();
  if (!fs.existsSync(filePath)) return memo;
  try {
    const prev = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const list of Object.values(prev)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item.url && item.title) memo.set(item.url, { title: item.title, image: item.image || '' });
      }
    }
  } catch {
    // 初回や破損時は、無視して取得し直す
  }
  return memo;
}

async function resolveMetas(paths, prevMemo) {
  const result = new Map();
  const missing = [];
  for (const p of paths) {
    const prev = prevMemo.get(BLOG_ORIGIN + p);
    if (prev) result.set(p, prev);
    else missing.push(p);
  }
  const fetched = await mapPool(missing, CONCURRENCY, (p) => fetchArticleMeta(BLOG_ORIGIN + p));
  missing.forEach((p, i) => {
    if (fetched[i] && fetched[i].title) result.set(p, fetched[i]);
  });
  return result;
}

async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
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
      dimensionFilter: {
        filter: {
          fieldName: 'pagePath',
          stringFilter: { matchType: 'CONTAINS', value: 'blog-entry-' },
        },
      },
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

  // 閲覧数が同じ記事の順番が、実行のたびに入れ替わらないよう、URLでも並べる
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, FETCH_LIMIT)
    .map(([pathName]) => pathName);
}

async function fetchArticleMeta(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'SekalogRankingBot/1.0' },
      signal: AbortSignal.timeout(15000),
    });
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
