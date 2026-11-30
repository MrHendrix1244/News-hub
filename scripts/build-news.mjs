// Fetches all configured feeds and writes public/news.json. No dependencies (Node 20+).
import { readFile, writeFile } from 'node:fs/promises';

const cfg = JSON.parse(await readFile(new URL('../feeds.json', import.meta.url), 'utf8'));
const MAX_PER_TOPIC = 40;
const MAX_AGE_H = 48;
const UA = 'Mozilla/5.0 (compatible; NewsHub/1.0)';

const gnews = ({ query, region }) => {
  const loc = region === 'nz' ? 'hl=en-NZ&gl=NZ&ceid=NZ:en' : 'hl=en-GB&gl=GB&ceid=GB:en';
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query + ' when:2d')}&${loc}`;
};

const decode = (s = '') =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : '';
};

const hostName = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

export function parseFeed(xml, feedUrl) {
  const channelTitle = decode(tag(xml, 'title'));
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  return blocks.map((b) => {
    let title = decode(tag(b, 'title'));
    let link = decode(tag(b, 'link'));
    if (!link) { const m = b.match(/<link[^>]*href="([^"]+)"/i); link = m ? m[1] : ''; }
    const date = new Date(decode(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date')));
    let source = decode(tag(b, 'source'));
    if (!feedUrl.includes('news.google.com')) source = source || channelTitle.replace(/\s*[-|:].*$/, '') || hostName(feedUrl);
    // Many feeds (Google News especially) append " - Source" to titles
    if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3));
    let summary = feedUrl.includes('news.google.com') ? '' : decode(tag(b, 'description') || tag(b, 'summary')).slice(0, 220);
    return { title, link, source, summary, ts: isNaN(date) ? 0 : date.getTime() };
  }).filter((i) => i.title && i.link.startsWith('http'));
}

async function fetchFeed(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return parseFeed(await res.text(), url);
  } catch (e) {
    console.warn(`feed failed: ${url} (${e.message})`);
    return [];
  }
}

const norm = (t) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').slice(0, 8).join(' ');

function merge(lists, maxAgeMs) {
  const cutoff = Date.now() - maxAgeMs;
  const seen = new Set();
  return lists.flat()
    .filter((i) => i.ts >= cutoff && i.ts <= Date.now() + 3600e3)
    .sort((a, b) => b.ts - a.ts)
    .filter((i) => { const k = norm(i.title); if (seen.has(k)) return false; seen.add(k); return true; });
}

const urlsFor = (t) => [...(t.q || []).map(gnews), ...(t.feeds || [])];
const allUrls = [...new Set([...cfg.topics.flatMap(urlsFor), ...urlsFor(cfg.breaking)])];
const results = new Map(await Promise.all(allUrls.map(async (u) => [u, await fetchFeed(u)])));

const topics = cfg.topics.map((t) => ({
  id: t.id,
  name: t.name,
  items: merge(urlsFor(t).map((u) => results.get(u)), MAX_AGE_H * 3600e3).slice(0, MAX_PER_TOPIC),
}));

const breakingWord = /\b(breaking|live:|live updates|just in|urgent)\b/i;
const breaking = merge(
  [...urlsFor(cfg.breaking).map((u) => results.get(u)),
   ...topics.map((t) => t.items.filter((i) => breakingWord.test(i.title)))],
  cfg.breaking.maxAgeMinutes * 60e3,
).slice(0, 15);

const ok = [...results.values()].filter((r) => r.length).length;
console.log(`feeds ok: ${ok}/${allUrls.length}`);
if (ok === 0) { console.error('All feeds failed; keeping previous news.json'); process.exit(1); }

await writeFile(new URL('../public/news.json', import.meta.url),
  JSON.stringify({ updated: Date.now(), breaking, topics }));
console.log('wrote public/news.json', topics.map((t) => `${t.id}:${t.items.length}`).join(' '), `breaking:${breaking.length}`);
